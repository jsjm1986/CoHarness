/**
 * Standing realms: a registered realm hook runs inside a fresh standing scope
 * BEFORE the preset subtree loads, so environment providers it installs are
 * what the composition's service lookups resolve — an SSH target's providers
 * shadowing `fs` for every agent joined to that realm's generation, while
 * agents outside the realm keep resolving the host's.
 */
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import Group from '@deepseek-ai/cordis-plugin-group'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import TerminalController from '@deepseek-ai/dsh-api-terminal-controller'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentPresetRegistry from '../src/index.ts'
import { environmentForAgent } from '../src/mount.ts'
import type { Config } from '../src/index.ts'
import type {} from '../src/types.ts'
import { externalMemberAgent, resolveChildExecution } from '@deepseek-ai/dsh-subagent'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
// The probe preset lives in its own root so the shared `system`/`user`
// fixture rosters keep their exact-enumeration assertions.
const ROOTS = [{ path: join(FIXTURES, 'realm'), trust: 'system' as const }]

/** Host-realm `fs` identity every unscoped composition resolves. */
const HOST_FS = { marker: 'host' }

declare global {
  var __PROBE_FS__: { tool: string; marker: string | undefined }[] | undefined
}

/** Boot the composition harness with a host `fs` a realm can shadow. */
async function harness(roster: Config = { default: 'probe', roots: ROOTS, includeUserRoot: false }): Promise<Context> {
  const ctx = new Context()
  provideWorkingDirectoryFixture(ctx)
  ctx.baseUrl = pathToFileURL(FIXTURES).href + '/'
  await ctx.plugin(Loader)
  await ctx.plugin(PluginPackages)
  ctx.loader.builtins.include = Include
  ctx.loader.builtins.group = Group
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresetRegistry, roster)
  ctx.provide('fs', HOST_FS)
  contexts.push(ctx)
  return ctx
}

/** Compose one agent under `presetId`, joining `realm`'s generation when given. */
async function agentOn(ctx: Context, id: string, presetId?: string, realm?: string): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId: SessionId(id),
    setup: async (agentCtx: Context) => void await ctx.agentPresets.mount(agentCtx, presetId, realm),
  })
  return handle.agent
}

/** The `fs` markers every probe row registration captured, in mount order. */
const probeMarkers = (): (string | undefined)[] =>
  (globalThis.__PROBE_FS__ ?? []).filter(entry => entry.tool === 'probe').map(entry => entry.marker)

/** Install one shadowed `fs` on the standing scope, mirroring an SSH realm. */
function shadowFs(scopeCtx: Context, marker: string): void {
  const isolate = Object.create(scopeCtx[Context.isolate]) as Record<string, symbol>
  isolate['fs'] = Symbol('fs')
  scopeCtx[Context.isolate] = isolate
  scopeCtx.provide('fs', { marker })
}

let ctx: Context
const contexts: Context[] = []
beforeEach(async () => {
  globalThis.__PROBE_FS__ = []
  ctx = await harness()
})
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  globalThis.__PROBE_FS__ = undefined
})

describe('standing realms', () => {
  it('discovers an SSH-bound Session terminal shell in its standing execution realm', async () => {
    const local = {
      terminalEnvironment: vi.fn(async () => ({ platform: 'posix', defaultShell: '/local/shell' })),
      resolveExecutable: vi.fn(async (path: string) => path),
    }
    const remote = {
      terminalEnvironment: vi.fn(async () => ({ platform: 'posix', defaultShell: '/remote/shell' })),
      resolveExecutable: vi.fn(async (path: string) => path),
    }
    ctx.provide('subprocess', local as never)
    ctx.provide('sandboxPolicy', {} as never)
    await ctx.plugin(TypertRegistry)
    ctx.agentPresets.registerRealm('ssh-terminal', async (scope) => {
      const isolate = Object.create(scope[Context.isolate]) as Record<string, symbol>
      isolate['subprocess'] = Symbol('subprocess')
      scope[Context.isolate] = isolate
      scope.provide('subprocess', remote as never)
    })
    await ctx.plugin(TerminalController)
    const { agent } = await ctx.agents.create({
      sessionId: SessionId('ssh-terminal-owner'),
      meta: { sshTarget: 7 },
      setup: async (scope) => { await ctx.agentPresets.mount(scope, 'probe', 'ssh-terminal') },
    })
    const shells = await ctx.terminalController.shells(agent, new AbortController().signal)
    expect(shells[0]?.path).toBe('/remote/shell')
    expect(local.terminalEnvironment).not.toHaveBeenCalled()
    expect(remote.terminalEnvironment).toHaveBeenCalledOnce()
  })

  it('refuses an SSH-bound terminal whose standing realm has no subprocess provider', async () => {
    const local = { terminalEnvironment: vi.fn(), resolveExecutable: vi.fn() }
    ctx.provide('subprocess', local as never)
    ctx.provide('sandboxPolicy', {} as never)
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(TerminalController)
    const { agent } = await ctx.agents.create({ sessionId: SessionId('missing-ssh-realm'), meta: { sshTarget: 7 } })
    await expect(ctx.terminalController.shells(agent, new AbortController().signal))
      .rejects.toThrow('requires subprocess and sandbox policy providers')
    expect(local.terminalEnvironment).not.toHaveBeenCalled()
  })

  it('runs the realm hook before the preset rows so they resolve the shadowed service', async () => {
    ctx.agentPresets.registerRealm('ssh-a', async (scopeCtx) => { shadowFs(scopeCtx, 'realm-a') })

    await agentOn(ctx, 'sess-a', 'probe', 'ssh-a')

    expect(probeMarkers()).toEqual(['realm-a'])
  })

  it('keeps the host service for agents outside the realm', async () => {
    ctx.agentPresets.registerRealm('ssh-a', async (scopeCtx) => { shadowFs(scopeCtx, 'realm-a') })

    await agentOn(ctx, 'sess-host', 'probe')
    await agentOn(ctx, 'sess-a', 'probe', 'ssh-a')

    expect(probeMarkers()).toEqual(['host', 'realm-a'])
    expect(ctx.fs).toBe(HOST_FS)
  })

  it('isolates two subjects of one target into separate generations', async () => {
    ctx.agentPresets.registerRealm('ssh-a', async (scopeCtx) => { shadowFs(scopeCtx, 'realm-a') })
    ctx.agentPresets.registerRealm('ssh-b', async (scopeCtx) => { shadowFs(scopeCtx, 'realm-b') })

    await agentOn(ctx, 'sess-a', 'probe', 'ssh-a')
    await agentOn(ctx, 'sess-b', 'probe', 'ssh-b')

    expect(probeMarkers()).toEqual(['realm-a', 'realm-b'])
  })

  it('reuses a live realm generation instead of remounting', async () => {
    const hook = vi.fn(async (scopeCtx: Context) => { shadowFs(scopeCtx, 'realm-a') })
    ctx.agentPresets.registerRealm('ssh-a', hook)

    await agentOn(ctx, 'sess-a', 'probe', 'ssh-a')
    await agentOn(ctx, 'sess-a2', 'probe', 'ssh-a')

    expect(hook).toHaveBeenCalledTimes(1)
    expect(probeMarkers()).toEqual(['realm-a'])
  })

  it('rejects an agent joining an unregistered realm', async () => {
    await expect(agentOn(ctx, 'sess-x', 'probe', 'ghost')).rejects.toThrow('unknown standing realm')
  })

  it('re-runs the hook on the first join after invalidation', async () => {
    let generation = 0
    ctx.agentPresets.registerRealm('ssh-a', async (scopeCtx) => {
      generation += 1
      shadowFs(scopeCtx, `realm-a-g${String(generation)}`)
    })

    await agentOn(ctx, 'sess-a', 'probe', 'ssh-a')
    ctx.agentPresets.invalidateRealm('ssh-a')
    await agentOn(ctx, 'sess-b', 'probe', 'ssh-a')

    expect(generation).toBe(2)
    expect(probeMarkers()).toEqual(['realm-a-g1', 'realm-a-g2'])
  })

  it.each(['file', 'declared'] as const)('refuses new inherited bindings under an invalidated %s realm', async (kind) => {
    const preset = kind === 'file' ? 'probe' : 'declared-remote'
    if (kind === 'declared') {
      const unregister = await ctx.agentPresets.register({ id: preset, plugins: [] })
      ctx.effect(() => unregister)
    }
    let generation = 0
    const realm = 'ssh-inherited'
    ctx.agentPresets.registerRealm(realm, (scope) => { shadowFs(scope, `joined-${String(++generation)}`) })
    const parent = await agentOn(ctx, 'before-invalidation', preset, realm)
    const inherit = (agent: Agent, id: string) => ctx.agents.create({
      sessionId: SessionId(id), setup: (scope) => { ctx.agentPresets.composeFrom(scope, agent.ctx) },
    })
    const existing = await inherit(parent, 'existing-child')
    ctx.agentPresets.invalidateRealm(realm)

    await expect(inherit(parent, 'new-child')).rejects.toThrow('standing realm was invalidated')
    expect(environmentForAgent(ctx, existing.agent, 'fs')).toEqual({ marker: 'joined-1' })
    const replacement = await agentOn(ctx, 'after-invalidation', preset, realm)
    const joined = await inherit(replacement, 'replacement-child')
    expect(environmentForAgent(ctx, joined.agent, 'fs')).toEqual({ marker: 'joined-2' })
    expect(environmentForAgent(ctx, existing.agent, 'fs')).toEqual({ marker: 'joined-1' })
    await existing.dispose()
    await joined.dispose()
  })

  it.each(['file', 'declared'] as const)('joins an independently selected %s preset in the parent realm', async (kind) => {
    const realm = 'independent-ssh', presetId = kind === 'file' ? 'probe' : 'independent'
    if (kind === 'declared') {
      const unregister = await ctx.agentPresets.register({ id: presetId, plugins: [] })
      ctx.effect(() => unregister)
    }
    const hook = vi.fn((scope: Context) => { shadowFs(scope, `independent-${String(hook.mock.calls.length)}`) })
    ctx.agentPresets.registerRealm(realm, hook)
    const parent = await agentOn(ctx, 'independent-parent', 'probe', realm)
    const selected = kind === 'file' ? parent : await agentOn(ctx, 'independent-seed', presetId, realm)
    const child = await ctx.agents.create({ sessionId: SessionId('independent-child'), setup: async (agentCtx) => {
      await ctx.agentPresets.composeInParentRealm(agentCtx, parent.ctx, presetId)
    } })
    expect(ctx.agentPresets.composedPreset(child.agent.ctx)).toBe(presetId)
    expect(environmentForAgent(ctx, child.agent, 'fs')).toBe(environmentForAgent(ctx, selected, 'fs'))
    expect(hook).toHaveBeenCalledTimes(kind === 'file' ? 1 : 2)
  })

  it('does not retire other realms when one is invalidated', async () => {
    const hooks = { a: 0, b: 0 }
    ctx.agentPresets.registerRealm('ssh-a', async (scopeCtx) => { hooks.a += 1; shadowFs(scopeCtx, 'a') })
    ctx.agentPresets.registerRealm('ssh-b', async (scopeCtx) => { hooks.b += 1; shadowFs(scopeCtx, 'b') })

    await agentOn(ctx, 'sess-a', 'probe', 'ssh-a')
    await agentOn(ctx, 'sess-b', 'probe', 'ssh-b')
    ctx.agentPresets.invalidateRealm('ssh-a')
    await agentOn(ctx, 'sess-b2', 'probe', 'ssh-b')

    expect(hooks).toEqual({ a: 1, b: 1 })
  })

  it('rolls the generation back when the realm hook fails', async () => {
    let calls = 0
    ctx.agentPresets.registerRealm('ssh-a', async () => {
      calls += 1
      if (calls === 1) throw new Error('realm admission failed')
    })

    await expect(agentOn(ctx, 'sess-a', 'probe', 'ssh-a')).rejects.toThrow('realm admission failed')
    await agentOn(ctx, 'sess-b', 'probe', 'ssh-a')
    expect(calls).toBe(2)
  })

  it('resolves external members in their standing SSH realm and never falls back to Host services', async () => {
    const host = { resolveExecutable: vi.fn() }
    ctx.provide('subprocess', host as never)
    const target = { targetKey: 'remote-directory', displayPath: '/remote-only' }
    const remote = { resolveExecutable: vi.fn(async () => '/remote/bin/agent') }
    const filesystem = {
      resolve: vi.fn(async () => target), stat: vi.fn(async () => ({ type: 'directory' })),
      processPath: vi.fn(() => '/remote/canonical'),
    }
    const make = async (label: string, services: Record<string, unknown>) => {
      ctx.agentPresets.registerRealm(label, async (scope) => {
        const isolate = Object.create(scope[Context.isolate]) as Record<string, symbol>
        for (const name of Object.keys(services)) isolate[name] = Symbol(name)
        scope[Context.isolate] = isolate
        for (const [name, value] of Object.entries(services)) scope.provide(name, value)
      })
      return (await ctx.agents.create({ sessionId: SessionId(label), meta: { cwd: '/remote-only', sshTarget: 17 },
        setup: async agentCtx => void await ctx.agentPresets.mount(agentCtx, 'probe', label),
      })).agent
    }
    const agent = await make('external-remote', { fs: filesystem, subprocess: remote })
    const signal = new AbortController().signal
    const execution = await resolveChildExecution(ctx, agent, undefined, signal)
    expect(execution.cwd).toBe('/remote/canonical')
    expect(execution.target).toBe('ssh:17')
    expect(execution.subprocess.resolveExecutable === remote.resolveExecutable).toBe(true)
    expect(filesystem.resolve).toHaveBeenCalledWith('/remote-only', { signal })
    expect(externalMemberAgent(ctx, agent.id) === agent).toBe(true)
    expect(() => externalMemberAgent(ctx, SessionId('missing'))).toThrow('no active execution owner')
    await expect(resolveChildExecution(ctx, agent, undefined, AbortSignal.abort())).rejects.toThrow()
    filesystem.stat.mockResolvedValueOnce({ type: 'file' })
    await expect(resolveChildExecution(ctx, agent, undefined, signal)).rejects.toThrow('not a directory')
    const noProcess = await make('external-no-process', { fs: filesystem })
    await expect(resolveChildExecution(ctx, noProcess, undefined, signal)).rejects.toThrow('no subprocess provider')
    const noFiles = await make('external-no-files', { subprocess: remote })
    await expect(resolveChildExecution(ctx, noFiles, undefined, signal)).rejects.toThrow('no filesystem provider')
    expect(host.resolveExecutable).not.toHaveBeenCalled()
  })

  it('addresses a declared preset realm through the fiber that installed its environment', async () => {
    const unregister = await ctx.agentPresets.register({ id: 'declared-remote', plugins: [] })
    ctx.effect(() => unregister)
    ctx.agentPresets.registerRealm('declared-ssh', (scope) => { shadowFs(scope, 'declared-remote') })
    const remote = await agentOn(ctx, 'declared-session', 'declared-remote', 'declared-ssh')
    expect(environmentForAgent(ctx, remote, 'fs')).toEqual({ marker: 'declared-remote' })
    expect(environmentForAgent(ctx, remote, 'subprocess')).toBeUndefined()
  })

  it('shares an activating declared realm and replaces its retired generation for new joins', async () => {
    const unregister = await ctx.agentPresets.register({ id: 'declared-remote', plugins: [] })
    ctx.effect(() => unregister)
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const hook = vi.fn(async (scope: Context) => {
      const generation = hook.mock.calls.length
      if (generation === 1) { started.resolve(undefined); await release.promise }
      shadowFs(scope, `declared-${String(generation)}`)
    })
    ctx.agentPresets.registerRealm('declared-ssh', hook)
    const first = agentOn(ctx, 'declared-first', 'declared-remote', 'declared-ssh')
    await started.promise
    const second = agentOn(ctx, 'declared-second', 'declared-remote', 'declared-ssh')
    release.resolve(undefined)
    const existing = await Promise.all([first, second])
    expect(hook).toHaveBeenCalledTimes(1)
    ctx.agentPresets.invalidateRealm('declared-ssh')
    const third = await agentOn(ctx, 'declared-third', 'declared-remote', 'declared-ssh')
    expect(hook).toHaveBeenCalledTimes(2)
    for (const agent of existing) expect(environmentForAgent(ctx, agent, 'fs')).toEqual({ marker: 'declared-1' })
    expect(environmentForAgent(ctx, third, 'fs')).toEqual({ marker: 'declared-2' })
  })

  it('waits for an activating realm to release its effects when the declaration retires', async () => {
    const unregister = await ctx.agentPresets.register({ id: 'declared-remote', plugins: [] })
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const collected = vi.fn()
    ctx.agentPresets.registerRealm('declared-ssh', async (scope) => {
      scope.effect(() => collected)
      started.resolve(undefined)
      await release.promise
    })
    const join = agentOn(ctx, 'declared-retiring', 'declared-remote', 'declared-ssh')
    const refused = expect(join).rejects.toThrow('the declared composition is unavailable')
    await started.promise
    const completed = vi.fn()
    const retirement = unregister().then(completed)
    try {
      await Promise.resolve()
      expect(completed).not.toHaveBeenCalled()
    } finally { release.resolve(undefined) }
    await refused
    await retirement
    expect(collected).toHaveBeenCalledOnce()
    expect(completed).toHaveBeenCalledOnce()
  })

  it('exposes the realm-installed environment through environmentForAgent', async () => {
    ctx.agentPresets.registerRealm('ssh-a', async (scopeCtx) => { shadowFs(scopeCtx, 'realm-a') })

    const agent = await agentOn(ctx, 'sess-env', 'probe', 'ssh-a')
    const hostAgent = await agentOn(ctx, 'sess-env-host', 'probe')

    expect(environmentForAgent(ctx, agent, 'fs')).toEqual({ marker: 'realm-a' })
    // A host composition has no realm environment: callers isolating on it
    // must see undefined, never the host's own `fs`.
    expect(environmentForAgent(ctx, hostAgent, 'fs')).toBeUndefined()
  })

  it('returns undefined from environmentForAgent for an agent joined to no preset', async () => {
    const unmounted = ctx.extend({})

    expect(environmentForAgent(ctx, { ctx: unmounted }, 'fs')).toBeUndefined()
  })
})
