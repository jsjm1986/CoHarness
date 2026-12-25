import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import ShellExecutor from '@deepseek-ai/dsh-shell'
import { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { JsonRpcTransportPeer, SessionEventNotification } from '@deepseek-ai/dsh-sdk-protocol'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function storageRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdk-resume-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

async function runtime(root: string, persistence = true) {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  if (persistence) await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter([textResponse('remembered')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const events: SessionEventNotification[] = []
  const transport: JsonRpcTransportPeer = {
    request: async () => { throw new Error('unexpected server request') },
    notify: (method, params) => {
      if (method === 'session.event') events.push(params as SessionEventNotification)
    },
  }
  const server = new HarnessSdkJsonRpcServer(ctx, transport)
  cleanups.push(() => server.shutdown().then(() => {}))
  return { ctx, server, adapter, events }
}

async function initialized(root: string) {
  const result = await runtime(root)
  await result.server.initialize({ cwd: root, provider: 'mock', model: 'mock' })
  return result
}

/** The resumed model only returns text; permission state still uses the real services. */
class UnusedShell extends ShellExecutor {
  static inject = ['sandboxPolicy']
  override get sandboxMode() { return this.ctx.sandboxPolicy.defaultMode }
  override resolve(): never { throw new Error('Unexpected shell resolution') }
  override execute(): never { throw new Error('Unexpected shell execution') }
}

async function withPermissions(root: string) {
  const result = await initialized(root)
  await result.ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: root })
  await result.ctx.plugin(UnusedShell)
  await result.ctx.plugin(ApprovalService, { policy: 'never' })
  await result.ctx.plugin(PermissionPresetService, {
    presets: {
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
  })
  return result
}

describe('SDK persisted session resume', () => {
  it('refuses directory requests without opening a session while the directory service reloads', async () => {
    const root = await storageRoot()
    const { ctx, server } = await initialized(root)
    const sessionId = SessionId('after-reload')
    await expect(server.getWorkingDirectory({ sessionId })).rejects.toThrow('working-directory: service unavailable')
    await expect(server.setWorkingDirectory({ sessionId, path: '.' })).rejects.toThrow('working-directory: service unavailable')
    expect(ctx.agents.get(sessionId)).toBeUndefined()
    expect(await ctx.sessionPersistence.stat(sessionId)).toBeUndefined()
    provideWorkingDirectoryFixture(ctx)
    await expect(server.getWorkingDirectory({ sessionId })).resolves.toEqual({ cwd: root })
    await expect(server.setWorkingDirectory({ sessionId, path: 'child' })).resolves.toEqual({ cwd: join(root, 'child') })
  })

  it.each([undefined, 'danger-full-access'])('applies persisted or explicit permissions before resumed execution: %s', async (permissionMode) => {
    const root = await storageRoot()
    const sessionId = SessionId('saved-permissions')
    const first = await withPermissions(root)
    await first.server.prompt({ sessionId, contentBlocks: [{ type: 'text', text: 'remember' }] })
    await first.server.wait({ sessionId })
    first.ctx.permissionPresets.set(first.ctx.agents.get(sessionId)!.session, 'workspace-write')
    await first.server.shutdown()
    await first.ctx.fiber.dispose()

    const second = await withPermissions(root)
    const modes: string[] = []
    // A plugin can queue work while the restored Agent is being published.
    second.ctx.on('agent/created', ({ agent }) => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'continue during publication' }], source: { kind: 'user' },
      }))
    })
    second.ctx.on('agent/pre-step', (input, next) => {
      modes.push(second.ctx.sandboxPolicy.resolve({ session: input.agent.session }).mode)
      return next()
    })
    await second.server.handleRequest('session/resume', { sessionId, permissionMode })
    await second.server.wait({ sessionId })
    const expected = permissionMode ?? 'workspace-write'
    const session = second.ctx.agents.get(sessionId)!.session
    expect(modes).toEqual([expected])
    expect(second.ctx.permissionPresets.current(session)).toBe(expected)
    expect(second.ctx.approval.overrideOf(session)).toBe(permissionMode === undefined ? 'ask' : 'never')
    expect(second.adapter.requests).toHaveLength(1)
    await second.server.shutdown()
    await second.ctx.fiber.dispose()

    const third = await withPermissions(root)
    await third.server.resume({ sessionId })
    expect(third.ctx.permissionPresets.current(third.ctx.agents.get(sessionId)!.session)).toBe(expected)
    expect(third.ctx.sandboxPolicy.defaultMode).toBe('danger-full-access')
    expect(third.adapter.requests).toHaveLength(0)
  })

  it('rejects unsupported permission overrides before opening history and permits retry', async () => {
    const root = await storageRoot()
    const { ctx, server } = await initialized(root)
    const open = vi.spyOn(ctx.sessionPersistence, 'open')
    await expect(server.resume({ sessionId: 'saved', permissionMode: 'danger-full-access' }))
      .rejects.toThrow('requires the permission-presets service')
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: root })
    await ctx.plugin(UnusedShell)
    await ctx.plugin(ApprovalService, { policy: 'never' })
    await ctx.plugin(PermissionPresetService, {
      presets: { 'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' } },
    })
    await expect(server.resume({ sessionId: 'saved', permissionMode: 'unknown' })).rejects.toThrow('unknown preset')
    expect(open).not.toHaveBeenCalled()
    expect(ctx.agents.list()).toHaveLength(0)
    await expect(server.resume({ sessionId: 'saved' })).rejects.toThrow()
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('rejects malformed permission overrides at the wire boundary', async () => {
    const { server } = await initialized(await storageRoot())
    for (const permissionMode of ['', null, 17, true, {}]) {
      await expect(server.handleRequest('session/resume', { sessionId: 'saved', permissionMode }))
        .rejects.toThrow('permissionMode must be a non-empty string')
    }
  })

  it('rejects unknown resume fields before restoring a session', async () => {
    const { server } = await initialized(await storageRoot())
    const resume = vi.spyOn(server, 'resume')
    const params = { sessionId: 'saved', permission_mode: 'read-only' }
    await expect(server.handleRequest('session/resume', params)).rejects.toThrow('permission_mode')
    expect(resume).not.toHaveBeenCalled()
  })

  it('rejects independent subagent restoration before opening or repairing its log', async () => {
    const root = await storageRoot()
    const { ctx, server } = await initialized(root)
    const child = await ctx.agents.create({
      sessionId: SessionId('saved-child'),
      meta: { origin: 'subagent', parentSession: SessionId('creator'), cwd: root },
    })
    child.agent.session.append('turn/start', { turn: 1 })
    await ctx.sessions.flush(child.agent.session)
    await child.dispose()
    const resume = vi.spyOn(ctx.agents, 'resume')
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(server.resume({ sessionId: 'saved-child' })).rejects.toThrow('resume its root session instead')
    }
    expect(resume).not.toHaveBeenCalled()
    expect(ctx.agents.get(SessionId('saved-child'))).toBeUndefined()
    await expect(server.shutdown()).resolves.toEqual({})
  })

  it('restores a non-main identity, preserves history and origin, and appends a new turn', async () => {
    const root = await storageRoot()
    const first = await initialized(root)
    await first.server.prompt({ sessionId: 'saved-session', contentBlocks: [{ type: 'text', text: 'remember kiwi' }] })
    await first.server.wait({ sessionId: 'saved-session' })
    const original = first.ctx.agents.get(SessionId('saved-session'))!.session.snapshotEvents()
    await first.server.shutdown()
    await first.ctx.fiber.dispose()

    const second = await runtime(root)
    await second.server.initialize({ cwd: tmpdir(), provider: 'mock', model: 'resumed-model', maxTokens: 123 })
    await expect(second.server.handleRequest('session/resume', { sessionId: 'saved-session' }))
      .resolves.toEqual({})
    const restored = second.ctx.agents.get(SessionId('saved-session'))!.session
    expect(restored.header.cwd).toBe(root)
    expect(restored.snapshotEvents().slice(0, original.length)).toEqual(original)
    expect(restored.snapshotEvents().at(-1)).toMatchObject({ type: 'session/end-seed' })
    expect(second.adapter.requests).toHaveLength(0)
    expect(second.events).toEqual([])
    await second.server.prompt({ sessionId: 'saved-session', contentBlocks: [{ type: 'text', text: 'what did I say?' }] })
    await second.server.wait({ sessionId: 'saved-session' })
    expect(second.events.length).toBeGreaterThan(0)
    expect(second.events.every(notification => notification.event.seq > original.at(-1)!.seq)).toBe(true)
    const request = JSON.stringify(second.adapter.requests[0])
    expect(request).toContain('remember kiwi')
    expect(request).toContain('remembered')
    expect(request).toContain('what did I say?')
    expect(second.adapter.requests[0]).toMatchObject({ model: 'resumed-model', maxTokens: 123 })
    expect(restored.snapshotEvents().slice(0, original.length)).toEqual(original)
    expect(restored.snapshotEvents().filter(event => event.type === 'turn/end')).toHaveLength(2)
    await expect(second.server.resume({ sessionId: 'saved-session' })).rejects.toThrow('already open')
  })

  it('repairs an interrupted final turn before accepting new input', async () => {
    const root = await storageRoot()
    const first = await initialized(root)
    await first.server.prompt({ sessionId: 'interrupted', contentBlocks: [{ type: 'text', text: 'first turn' }] })
    await first.server.wait({ sessionId: 'interrupted' })
    await first.server.shutdown()
    const handle = await first.ctx.sessionPersistence.open(SessionId('interrupted'), 'write')
    try {
      const events = (await handle.read()).events
      const last = events.at(-1)!
      await handle.append([
        { type: 'turn/start', data: { turn: 2 }, seq: SessionSeq(last.seq + 1), time: last.time + 1 },
        { type: 'step/start', data: { turn: 2, step: 1 }, seq: SessionSeq(last.seq + 2), time: last.time + 2 },
      ])
      await handle.flush()
    } finally {
      await handle.close()
    }
    await first.ctx.fiber.dispose()
    const second = await initialized(root)
    await second.server.resume({ sessionId: 'interrupted' })
    const restored = second.ctx.agents.get(SessionId('interrupted'))!.session
    expect(restored.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)).toMatchObject({
      type: 'turn/end', data: { turn: 2, reason: { kind: 'interrupted' } },
    })
    await second.server.prompt({ sessionId: 'interrupted', contentBlocks: [{ type: 'text', text: 'continue' }] })
    await second.server.wait({ sessionId: 'interrupted' })
    expect(restored.snapshotEvents().at(-1)).toMatchObject({
      type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } },
    })
  })

  it('rejects missing history and releases a failed resume for retry', async () => {
    const { ctx, server } = await initialized(await storageRoot())
    await expect(server.resume({ sessionId: 'missing' })).rejects.toThrow()
    await expect(server.resume({ sessionId: 'missing' })).rejects.toThrow()
    expect(ctx.agents.list()).toHaveLength(0)
    expect(ctx.sessions.get(SessionId('missing'))).toBeUndefined()
  })

  it('shares pending restoration with a prompt and rejects duplicate resume', async () => {
    const root = await storageRoot()
    const first = await initialized(root)
    await first.server.prompt({ sessionId: 'saved', contentBlocks: [{ type: 'text', text: 'original' }] })
    await first.server.wait({ sessionId: 'saved' })
    await first.server.shutdown()
    await first.ctx.fiber.dispose()
    const { ctx, server } = await initialized(root)
    const actualOpen = ctx.sessionPersistence.open.bind(ctx.sessionPersistence)
    const gate = Promise.withResolvers<undefined>()
    const opened = Promise.withResolvers<undefined>()
    const open = vi.spyOn(ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
      opened.resolve(undefined)
      await gate.promise
      return actualOpen(...args)
    })
    try {
      const restoring = server.resume({ sessionId: 'saved' })
      await opened.promise
      await expect(server.resume({ sessionId: 'saved' })).rejects.toThrow('already open or opening')
      const prompting = server.prompt({ sessionId: 'saved', contentBlocks: [{ type: 'text', text: 'followup' }] })
      gate.resolve(undefined)
      await restoring
      await prompting
      await server.wait({ sessionId: 'saved' })
      // resume owns both opens: the write claim, then the read open inside the
      // cold-recovery load. The prompt joined the pending creation and opened
      // nothing of its own.
      expect(open).toHaveBeenCalledTimes(2)
      expect(ctx.agents.list()).toHaveLength(1)
      await server.shutdown()
      expect(ctx.agents.list()).toHaveLength(0)
      await expect(server.resume({ sessionId: 'saved' })).rejects.toThrow('shutting down')
    } finally {
      gate.resolve(undefined)
    }
  })

  it('waits for pending restoration during shutdown and releases the restored Agent', async () => {
    const root = await storageRoot()
    const first = await initialized(root)
    await first.server.prompt({ sessionId: 'saved', contentBlocks: [{ type: 'text', text: 'original' }] })
    await first.server.wait({ sessionId: 'saved' })
    await first.server.shutdown()
    await first.ctx.fiber.dispose()
    const { ctx, server } = await initialized(root)
    const actualOpen = ctx.sessionPersistence.open.bind(ctx.sessionPersistence)
    const gate = Promise.withResolvers<undefined>()
    const opened = Promise.withResolvers<undefined>()
    vi.spyOn(ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
      opened.resolve(undefined)
      await gate.promise
      return actualOpen(...args)
    })
    try {
      const restoring = server.resume({ sessionId: 'saved' })
      await opened.promise
      const shutdown = server.shutdown()
      await expect(server.resume({ sessionId: 'another' })).rejects.toThrow('shutting down')
      gate.resolve(undefined)
      await Promise.all([restoring, shutdown])
      expect(ctx.agents.list()).toHaveLength(0)
    } finally {
      gate.resolve(undefined)
    }
  })

  it('rejects restoration when the profile has no persistence backend', async () => {
    const root = await storageRoot()
    const { ctx, server } = await runtime(root, false)
    await server.initialize({ cwd: root, provider: 'mock', model: 'mock' })
    await expect(server.resume({ sessionId: 'saved' })).rejects.toThrow('session persistence is not configured')
    expect(ctx.agents.list()).toHaveLength(0)
  })

  it('validates the wire identity and requires initialization', async () => {
    const { server } = await runtime(await storageRoot())
    for (const sessionId of [undefined, '', 17]) {
      await expect(server.handleRequest('session/resume', { sessionId })).rejects.toThrow('non-empty sessionId')
    }
    await expect(server.resume({ sessionId: 'saved' })).rejects.toThrow('initialized before session/resume')
  })
})
