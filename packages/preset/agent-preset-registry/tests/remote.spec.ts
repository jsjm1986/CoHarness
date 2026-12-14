/**
 * The agent-preset Remote namespace: the path-free roster a client reads, the
 * composition view behind the read-only viewer, and the per-session switch —
 * which is the only one of the three that mutates an agent.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { MessageId } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { remoteErrorOf, type RemoteFailure } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AgentPresetRegistry, { COMPOSITION_FILE, METADATA_FILE } from '@deepseek-ai/dsh-agent-preset-registry'
import type { Config } from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const ROOTS = [
  { path: join(FIXTURES, 'system'), trust: 'system' as const },
  { path: join(FIXTURES, 'user'), trust: 'user' as const },
]
// A row naming a package, the way an authored preset's rows do. Health
// resolves every row it can prove will start, so a path reaching outside the
// temp preset directory these tests seed would report the composition broken.
const VALID = '- id: prompt\n  name: \'@deepseek-ai/dsh-system-prompt\'\n'

/** Every temp preset root created by this file, removed after each test. */
const roots: string[] = []
/** Every harness Context, disposed after each test. */
const contexts: Context[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function remoteFailure(operation: Promise<unknown>): Promise<RemoteFailure> {
  try {
    await operation
  } catch (error: unknown) {
    const failure = remoteErrorOf(error)
    if (failure === undefined) throw error
    return failure
  }
  throw new Error('expected the Remote operation to fail')
}

function availableOf(failure: RemoteFailure): readonly string[] {
  if (!('available' in failure.details)) throw new Error('expected available preset ids')
  const available: unknown = failure.details.available
  if (!Array.isArray(available)
    || !available.every((value: unknown): value is string => typeof value === 'string')) {
    throw new Error('expected available preset ids')
  }
  return available
}

function reasonOf(failure: RemoteFailure): string {
  if (!('reason' in failure.details)) throw new Error('expected a preset failure reason')
  const reason: unknown = failure.details.reason
  if (typeof reason !== 'string') throw new Error('expected a preset failure reason')
  return reason
}

async function harness(
  roster: Config = { default: 'standard', roots: ROOTS, includeUserRoot: false },
): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(FIXTURES).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresetRegistry, roster)
  contexts.push(ctx)
  return ctx
}

async function agentOn(ctx: Context, id: string, presetId?: string): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId: SessionId(id),
    setup: async (agentCtx: Context) => void await ctx.agentPresets.mount(agentCtx, presetId),
  })
  return handle.agent
}

/** The recorded preset a restart replays, which is what a switch must move. */
const recordedPreset = (agent: Agent): unknown =>
  agent.session.snapshotEvents().findLast(event => event.type === 'agent-preset/selected')?.data

describe('the roster a client reads', () => {
  it('projects path-free rows, marking the default and carrying published metadata', async () => {
    const userRoot = await mkdtemp(join(tmpdir(), 'dsh-preset-remote-'))
    roots.push(userRoot)
    await mkdir(join(userRoot, 'documented'), { recursive: true })
    await writeFile(join(userRoot, 'documented', COMPOSITION_FILE), VALID)
    await writeFile(join(userRoot, 'documented', METADATA_FILE), 'name: 我的模式\ndescription: 只做检索。\n')
    const ctx = await harness({
      default: 'minimal',
      roots: [{ path: join(FIXTURES, 'system'), trust: 'system' }, { path: userRoot, trust: 'user' }],
      includeUserRoot: false,
    })

    const roster = await ctx.agentPresets.remoteExportList()

    expect(roster.authorable).toBe(true)
    expect(roster.modeSelectionEnabled).toBe(true)
    expect(roster.presets).toEqual([
      { id: 'documented', trust: 'user', isDefault: false, name: '我的模式', description: '只做检索。' },
      { id: 'minimal', trust: 'system', isDefault: true },
      { id: 'standard', trust: 'system', isDefault: false },
    ])
    // No row carries the composition's location: a preset is addressed by id
    // everywhere off the Host.
    expect(roster.presets.every(row => !('path' in row))).toBe(true)
  })

  it('keeps a broken preset on the roster with its reason', async () => {
    const userRoot = await mkdtemp(join(tmpdir(), 'dsh-preset-remote-'))
    roots.push(userRoot)
    await mkdir(join(userRoot, 'damaged'), { recursive: true })
    const ctx = await harness({
      default: 'standard',
      roots: [{ path: join(FIXTURES, 'system'), trust: 'system' }, { path: userRoot, trust: 'user' }],
      includeUserRoot: false,
    })

    const roster = await ctx.agentPresets.remoteExportList()

    // The directory still occupies the id, so a surface must be able to show
    // and delete it; offering it for selection is what the reason prevents.
    expect(roster.presets.find(row => row.id === 'damaged')?.broken).toEqual(expect.any(String))
  })

  it('answers an empty roster with nothing authorable', async () => {
    const ctx = await harness({ default: 'standard', roots: [], includeUserRoot: false })

    const roster = await ctx.agentPresets.remoteExportList()

    // Composing no presets is a valid deployment: every session then shares
    // the host composition, and nothing can be written either.
    expect(roster).toEqual({ presets: [], authorable: false, modeSelectionEnabled: true })
  })
})

describe('reading one composition', () => {
  it('rejects an empty id before resolving it', async () => {
    const ctx = await harness()
    const resolve = vi.spyOn(ctx.agentPresets, 'resolve')

    await expect(ctx.agentPresets.readDocument(''))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('answers the stored text with the row it belongs to', async () => {
    const ctx = await harness()

    const document = await ctx.agentPresets.readDocument('standard')

    // The shipped set is readable: it is the known-good composition a copy
    // starts from, and trust is what tells a surface to say so.
    expect(document).toEqual({
      agentPreset: 'standard',
      trust: 'system',
      content: await ctx.agentPresets.read('standard'),
    })
  })

  it('carries the display metadata a preset published', async () => {
    const userRoot = await mkdtemp(join(tmpdir(), 'dsh-preset-remote-'))
    roots.push(userRoot)
    await mkdir(join(userRoot, 'documented'), { recursive: true })
    await writeFile(join(userRoot, 'documented', COMPOSITION_FILE), VALID)
    await writeFile(join(userRoot, 'documented', METADATA_FILE), 'name: 我的模式\ndescription: 只做检索。\n')
    const ctx = await harness({
      default: 'documented',
      roots: [{ path: userRoot, trust: 'user' }],
      includeUserRoot: false,
    })

    const document = await ctx.agentPresets.readDocument('documented')

    // The viewer titles the dialog from the published name, so both optional
    // fields have to survive the projection rather than only the id.
    expect(document).toEqual({
      agentPreset: 'documented',
      trust: 'user',
      content: VALID,
      name: '我的模式',
      description: '只做检索。',
    })
  })

  it('refuses an id no root supplies', async () => {
    const ctx = await harness()

    const failure = await remoteFailure(ctx.agentPresets.readDocument('never-existed'))

    expect(failure).toMatchObject({
      code: 'agent-preset/not-found',
      details: {
        agentPreset: 'never-existed',
      },
    })
    expect(failure.message)
      .toMatch(/^agent-presets: preset "never-existed" not found \(available: .+\)$/)
    expect(availableOf(failure)).toEqual(expect.arrayContaining(['minimal', 'standard']))
  })

  it('raises an unrelated read failure through the RemoteError boundary', async () => {
    const ctx = await harness()
    const thrown = new Error('disk failed')
    vi.spyOn(ctx.agentPresets, 'read').mockRejectedValueOnce(thrown)

    const failure = await remoteFailure(ctx.agentPresets.readDocument('standard'))
    expect(failure.code).toBe('gateway/internal')
    expect(failure.message).toContain('disk failed')
    expect(failure.cause).toBe(thrown)
  })
})

describe('authoring over Remote', () => {
  it('rejects empty source, target, and delete ids before authoring', async () => {
    const ctx = await harness()
    const copy = vi.spyOn(ctx.agentPresets, 'copy')
    const remove = vi.spyOn(ctx.agentPresets, 'remove')

    for (const operation of [
      () => ctx.agentPresets.remoteExportCopy('', 'mine'),
      () => ctx.agentPresets.remoteExportCopy('standard', ''),
      () => ctx.agentPresets.remoteExportDelete(''),
    ]) {
      await expect(operation()).rejects.toMatchObject({ code: 'gateway/bad-request' })
    }
    expect(copy).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('copies and deletes through the Remote adapters', async () => {
    const userRoot = await mkdtemp(join(tmpdir(), 'dsh-preset-remote-'))
    roots.push(userRoot)
    const ctx = await harness({
      default: 'standard',
      roots: [{ path: join(FIXTURES, 'system'), trust: 'system' }, { path: userRoot, trust: 'user' }],
      includeUserRoot: false,
    })

    await ctx.agentPresets.remoteExportCopy('standard', 'mine', '我的模式')
    expect((await ctx.agentPresets.resolve('mine')).name).toBe('我的模式')

    await ctx.agentPresets.remoteExportDelete('mine')
    await expect(ctx.agentPresets.resolve('mine')).rejects.toThrow(/not found/)
  })

  it('preserves not-found details for an unknown copy source', async () => {
    const ctx = await harness()

    const failure = await remoteFailure(ctx.agentPresets.remoteExportCopy('never-existed', 'mine'))

    expect(failure).toMatchObject({
      code: 'agent-preset/not-found',
      details: {
        agentPreset: 'never-existed',
      },
    })
    expect(failure.message)
      .toMatch(/^agent-presets: preset "never-existed" not found \(available: .+\)$/)
    expect(availableOf(failure)).toEqual(expect.arrayContaining(['minimal', 'standard']))
  })

  it('preserves invalid-id and occupied-id failures', async () => {
    const ctx = await harness()

    const invalid = await remoteFailure(ctx.agentPresets.remoteExportCopy('standard', '../escape'))
    expect(invalid).toMatchObject({
      code: 'agent-preset/invalid',
      details: { agentPreset: '../escape' },
    })
    expect(reasonOf(invalid)).toContain('must match')

    const occupied = await remoteFailure(ctx.agentPresets.remoteExportCopy('standard', 'minimal'))
    expect(occupied).toMatchObject({
      code: 'agent-preset/invalid',
      details: { agentPreset: 'minimal' },
    })
    expect(reasonOf(occupied)).toContain('already exists')
  })

  it('keeps the requested id when no writable root exists', async () => {
    const ctx = await harness({
      default: 'standard',
      roots: [{ path: join(FIXTURES, 'system'), trust: 'system' }],
      includeUserRoot: false,
    })

    const failure = await remoteFailure(ctx.agentPresets.remoteExportCopy('standard', 'mine'))

    expect(failure).toMatchObject({
      code: 'agent-preset/read-only',
      details: { agentPreset: '' },
    })
    expect(reasonOf(failure)).toContain('no user-writable preset root')
  })

  it('preserves read-only and not-found delete failures', async () => {
    const ctx = await harness()

    const readOnly = await remoteFailure(ctx.agentPresets.remoteExportDelete('standard'))
    expect(readOnly).toMatchObject({
      code: 'agent-preset/read-only',
      details: { agentPreset: 'standard' },
    })
    expect(reasonOf(readOnly)).toContain('ships with the deployment')

    const missing = await remoteFailure(ctx.agentPresets.remoteExportDelete('never-existed'))
    expect(missing).toMatchObject({
      code: 'agent-preset/not-found',
      details: { agentPreset: 'never-existed' },
    })
    expect(availableOf(missing)).toEqual(expect.arrayContaining(['minimal', 'standard']))
  })

  it('raises an unrelated authoring failure through the RemoteError boundary', async () => {
    const ctx = await harness()
    const thrown = new Error('copy failed')
    vi.spyOn(ctx.agentPresets, 'copy').mockRejectedValueOnce(thrown)

    const failure = await remoteFailure(ctx.agentPresets.remoteExportCopy('standard', 'mine'))
    expect(failure.code).toBe('gateway/internal')
    expect(failure.message).toContain('copy failed')
    expect(failure.cause).toBe(thrown)
  })
})

describe('switching one session\'s composition', () => {
  it('rejects an empty preset id before queuing a switch', async () => {
    const ctx = await harness()
    const agent = await agentOn(ctx, 'sel-empty', 'standard')
    const recompose = vi.spyOn(ctx.agentPresets, 'recompose')

    await expect(ctx.agentPresets.select(agent, ''))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })
    expect(recompose).not.toHaveBeenCalled()
  })

  it('recomposes a blank session and records what it now runs', async () => {
    const ctx = await harness()
    const agent = await agentOn(ctx, 'sel-1', 'standard')

    expect(await ctx.agentPresets.select(agent, 'minimal')).toBe('minimal')

    // The header is written once at creation, so the switch lives in the log:
    // that is what a restart replays and what every projection resolves from.
    expect(ctx.agentPresets.composedPreset(agent.ctx)).toBe('minimal')
    expect(recordedPreset(agent)).toEqual({ agentPreset: 'minimal' })
  })

  it('switches a session that carries no conversation content', async () => {
    const ctx = await harness()
    const agent = await agentOn(ctx, 'sel-no-content', 'standard')

    expect(await ctx.agentPresets.select(agent, 'minimal')).toBe('minimal')
  })

  it('keeps the composition when the session already records the requested preset', async () => {
    const ctx = await harness()
    const handle = await ctx.agents.create({
      sessionId: SessionId('sel-same'),
      meta: { agentPreset: 'standard' },
      setup: async (agentCtx: Context) => void await ctx.agentPresets.mount(agentCtx, 'standard'),
    })
    const agent = handle.agent
    const recompose = vi.spyOn(ctx.agentPresets, 'recompose')

    expect(await ctx.agentPresets.select(agent, 'standard')).toBe('standard')

    expect(recompose).not.toHaveBeenCalled()
    expect(recordedPreset(agent)).toBeUndefined()
    expect(ctx.agentPresets.composedPreset(agent.ctx)).toBe('standard')
  })

  it('serializes two concurrent switches on one session', async () => {
    const ctx = await harness()
    const agent = await agentOn(ctx, 'sel-race', 'standard')

    // Both pass the blank check; unserialized, the second re-link finds the
    // record the first already replaced and two compositions end up in one
    // agent layer. A client's busy flag is not enforcement.
    await Promise.all([
      ctx.agentPresets.select(agent, 'minimal'),
      ctx.agentPresets.select(agent, 'standard'),
    ])

    // One winner, and the log agrees with it: the last committed switch.
    expect(recordedPreset(agent)).toEqual({ agentPreset: 'standard' })
    expect(ctx.agentPresets.composedPreset(agent.ctx)).toBe('standard')
  })

  it('locks the composition while the first input is still in the inbox', async () => {
    const ctx = await harness()
    const agent = await agentOn(ctx, 'sel-queued', 'standard')
    agent.send({
      id: MessageId('m-queued'),
      role: 'user',
      content: [{ type: 'text', text: 'hi' }],
      source: { kind: 'user' },
    }, 'next-turn', false)

    const pending = ctx.agentPresets.select(agent, 'minimal')
    const barrier = ctx.agentPresets.selectionBarrier(agent.id)
    expect(barrier).toBeDefined()
    expect(await remoteFailure(pending)).toMatchObject({ code: 'agent-preset/locked' })
    await expect(barrier).resolves.toBeUndefined()
    expect(ctx.agentPresets.selectionBarrier(agent.id)).toBeUndefined()
    expect(ctx.agentPresets.composedPreset(agent.ctx)).toBe('standard')
    expect(recordedPreset(agent)).toBeUndefined()
  })

  it('refuses once the conversation has started', async () => {
    const ctx = await harness()
    const agent = await agentOn(ctx, 'sel-locked', 'standard')
    // One content-bearing message is enough: the history from here on was
    // produced under `standard`'s tools, and a swap would strand those tool
    // calls. An empty turn alone does not end blankness — only real content does.
    agent.session.append('user/message', {
      id: MessageId('m-locked'),
      role: 'user',
      content: [{ type: 'text', text: 'hi' }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' })

    const failure = await remoteFailure(ctx.agentPresets.select(agent, 'minimal'))

    expect(failure).toMatchObject({
      code: 'agent-preset/locked',
      message: 'session "sel-locked" has already started; its agent preset is fixed',
      details: { sessionId: SessionId('sel-locked'), agentPreset: 'minimal' },
    })
    expect(ctx.agentPresets.composedPreset(agent.ctx)).toBe('standard')
    expect(recordedPreset(agent)).toBeUndefined()
  })

  it('leaves the session on its composition when the named preset is unknown', async () => {
    const ctx = await harness()
    const agent = await agentOn(ctx, 'sel-unknown', 'standard')

    const failure = await remoteFailure(ctx.agentPresets.select(agent, 'nope'))

    expect(failure).toMatchObject({
      code: 'agent-preset/not-found',
      details: { agentPreset: 'nope' },
    })
    expect(availableOf(failure)).toEqual(expect.arrayContaining(['minimal', 'standard']))
    // Resolution happens before any re-link, and nothing is recorded until the
    // swap commits.
    expect(ctx.agentPresets.composedPreset(agent.ctx)).toBe('standard')
    expect(recordedPreset(agent)).toBeUndefined()
  })

  it('serves a later switch after one was refused', async () => {
    const ctx = await harness()
    const agent = await agentOn(ctx, 'sel-after-failure', 'standard')

    await expect(ctx.agentPresets.select(agent, 'nope')).rejects.toThrow(/not found/)

    // The queue holds a failure-swallowing guard, so a refused switch does not
    // reject the next caller's chain.
    expect(await ctx.agentPresets.select(agent, 'minimal')).toBe('minimal')
  })

  it('reports an unusable composition with its discovery reason', async () => {
    const userRoot = await mkdtemp(join(tmpdir(), 'dsh-preset-remote-'))
    roots.push(userRoot)
    await mkdir(join(userRoot, 'damaged'), { recursive: true })
    const ctx = await harness({
      default: 'standard',
      roots: [{ path: join(FIXTURES, 'system'), trust: 'system' }, { path: userRoot, trust: 'user' }],
      includeUserRoot: false,
    })
    const agent = await agentOn(ctx, 'sel-broken', 'standard')

    const failure = await remoteFailure(ctx.agentPresets.select(agent, 'damaged'))

    expect(failure).toMatchObject({
      code: 'agent-preset/invalid',
      details: { agentPreset: 'damaged' },
    })
    expect(reasonOf(failure)).not.toBe('')
  })

  it('raises an unrelated switch failure through the RemoteError boundary', async () => {
    const ctx = await harness()
    const agent = await agentOn(ctx, 'sel-internal', 'standard')
    const thrown = new Error('mount failed')
    vi.spyOn(ctx.agentPresets, 'recompose').mockRejectedValueOnce(thrown)

    const failure = await remoteFailure(ctx.agentPresets.select(agent, 'minimal'))
    expect(failure.code).toBe('gateway/internal')
    expect(failure.message).toContain('mount failed')
    expect(failure.cause).toBe(thrown)
  })
})
