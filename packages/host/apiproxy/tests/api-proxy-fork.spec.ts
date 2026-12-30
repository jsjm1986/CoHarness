/** Session-fork boundaries, lineage, and inherited model routing. */

import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { sessionForkRequestSchema, sessionForkValueSchema } from '../src/api/sessions.schema.ts'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import SessionStore, { appendPluginRecord, pluginRecordOf, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry, { type ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:test-sidechat/forked': { childId: SessionId }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    'test/fork-side': boolean
  }
  interface SessionProjectionMap {
    'test/fork-side': boolean
  }
}
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'

const sid = (id: string): SessionId => id as SessionId

let nextRpc = 1
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`fork-${String(nextRpc++)}`), payload }
}

async function composed(workspaces: readonly Workspace[] = []): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  ctx.provide('workspaceRegistry', { list: () => workspaces, archivedSessionIds: [] } as never)
  ctx.agents.setFactory({
    createAgent: async (ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> => {
      const session = ctx.sessions.create(options.sessionId, {
        ...options.seed === undefined ? {} : { seed: [...options.seed] },
        ...options.meta === undefined ? {} : { meta: options.meta },
        ...options.inheritedEventCount === undefined ? {} : { inheritedEventCount: options.inheritedEventCount },
      })
      const agent = {} as Agent
      const agentCtx = ownerCtx.extend({ agent })
      Object.assign(agent, { id: session.id, session, status: 'idle', ctx: agentCtx })
      await options.setup?.(agentCtx, agent)
      await ctx.agents.register(agent)
      return { agent, dispose: () => Promise.resolve() , tryDisposeIdle: async () => false }
    },
    resume: () => Promise.reject(new Error('fork test sources are live')),
  })
  return ctx
}

/** Tail turn appended after the completed ones: left open, or closed as aborted (a stopped turn). */
type Tail = 'none' | 'open' | 'aborted'

async function liveAgent(
  ctx: Context,
  id: string,
  turns: number,
  tail: Tail = 'none',
  lineage: { parentSession?: SessionId; origin?: 'subagent' } = {},
): Promise<Session> {
  const session = ctx.sessions.create(sid(id), { meta: { cwd: '/proj', ...lineage } })
  for (let turn = 1; turn <= turns; turn++) {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `prompt ${String(turn)}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  if (tail !== 'none') {
    session.append('turn/start', { turn: turns + 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'open prompt' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    if (tail === 'aborted') session.append('turn/end', {
      turn: turns + 1,
      reason: { kind: 'aborted', reason: { kind: 'user' } },
    })
  }
  await ctx.agents.register({ id: session.id, session, status: 'idle', ctx } as Agent)
  return session
}

const api = (ctx: Context) => createApiProxy(ctx, {
  defaultModelSelection: () => ({ provider: 'default-provider', model: 'default-model' }),
  cwd: '/tmp',
})

describe('sessions.fork', () => {
  it('refuses a consultation before the first turn closes and leaves the original inbox alone', async () => {
    const ctx = await composed()
    try {
      const session = await liveAgent(ctx, 'developing', 0, 'open')
      const before = session.seq
      const id = 'a'.repeat(64)
      const proxy = api(ctx)
      const delivery = {
        sessionId: sid('consult-' + id), consultFrom: session.id, durable: true as const, mode: 'queue' as const,
        requestId: RpcId('thread-message-NEW_TASK-' + id),
        content: [{ type: 'text' as const, text: '【来自其他对话】协作请求。' }, { type: 'text' as const, text: 'Ready?' }],
      }
      for (const payload of [delivery, { ...delivery, sessionId: session.id }, { ...delivery, mode: 'steer' as const }]) {
        expect((await proxy.sessions.prompt(request(payload))).result).toMatchObject({ ok: false, error: { code: 'fork-unavailable' } })
      }
      expect(ctx.sessions.get(delivery.sessionId)).toBeUndefined()
      expect(session.seq).toBe(before)
    } finally { await ctx.fiber.dispose() }
  })

  it('holds the source identity during cold reads and refuses a concurrent removal', async () => {
    const ctx = await composed(), sessionId = sid('cold-fork-reservation')
    const entered = Promise.withResolvers<undefined>(), finish = Promise.withResolvers<never>()
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: sessionId, cwd: '/proj' } }],
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === sessionId ? { id: sessionId, cwd: '/proj' } : undefined),
      inspect: async () => { entered.resolve(undefined); return await finish.promise },
    } as never)
    try {
      const forking = api(ctx).sessions.fork(request({ sessionId }))
      await entered.promise
      expect(() => ctx.agents.reserveRemoval([sessionId])).toThrow('pending lifecycle')
      finish.reject(new Error('fixture read failed'))
      expect((await forking).result).toMatchObject({ ok: false, error: { code: 'internal' } })
      using _removal = ctx.agents.reserveRemoval([sessionId])
      expect((await api(ctx).sessions.fork(request({ sessionId }))).result)
        .toMatchObject({ ok: false, error: { code: 'fork-unavailable' } })
    } finally { await ctx.fiber.dispose() }
  })

  it('rejects unknown side conversation modes before opening a child', () => {
    const sessionId = 'fork-source'
    expect(sessionForkRequestSchema.safeParse({ sessionId, forkPurpose: 'sidechat' }).success).toBe(true)
    expect(sessionForkRequestSchema.safeParse({ sessionId, forkPurpose: 'other' }).success).toBe(false)
    expect(sessionForkRequestSchema.safeParse({ sessionId, forkPurpose: null }).success).toBe(false)
  })

  it('requires an active initializer for side branches and leaves ordinary forks unchanged', async () => {
    const ctx = await composed()
    try {
      const sessionId = (await liveAgent(ctx, 'extension-source', 1)).id
      const side = () => api(ctx).sessions.fork(request({ sessionId, forkPurpose: 'sidechat' as const }))
      expect((await side()).result).toMatchObject({ ok: false, error: { code: 'fork-unavailable' } })
      const initialize = vi.fn<(agent: Agent) => void>()
      const stop = ctx.on('session/fork-setup', purpose => purpose === 'sidechat' ? initialize : undefined)
      expect((await api(ctx).sessions.fork(request({ sessionId }))).result.ok).toBe(true)
      expect(initialize).not.toHaveBeenCalled()
      expect((await side()).result.ok).toBe(true)
      expect(initialize).toHaveBeenCalledOnce()
      stop()
      expect((await side()).result.ok).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it('cuts at the anchored completed turn and records lineage and cwd', async () => {
    const ctx = await composed()
    const source = await liveAgent(ctx, 'session-source', 2)
    const response = await api(ctx).sessions.fork(request({ sessionId: source.id, atSeq: 1 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    const child = ctx.sessions.get(response.result.value.sessionId)
    expect(child?.snapshotEvents().map(event => event.type)).toEqual([
      'turn/start', 'user/message', 'turn/end', 'session/end-seed',
    ])
    expect(child?.header.parentSession).toBe(source.id)
    expect(child?.header.cwd).toBe('/proj')
    await ctx.fiber.dispose()
  })

  it('attaches a subagent fork to its nearest workspace-owning ancestor', async () => {
    const accounted: SessionId[] = []
    const attachSession = vi.fn<(sessionId: SessionId) => Promise<void>>()
      .mockResolvedValue(undefined)
    const workspace = {
      sessionIds: accounted,
      attachSession,
    } as unknown as Workspace
    const ctx = await composed([workspace])
    const owner = await liveAgent(ctx, 'session-owner', 1)
    accounted.push(owner.id)
    const child = await liveAgent(ctx, 'session-child', 1, 'none', {
      parentSession: owner.id,
      origin: 'subagent',
    })
    const grandchild = await liveAgent(ctx, 'session-grandchild', 1, 'none', {
      parentSession: child.id,
      origin: 'subagent',
    })
    ctx.provide('sessionQuery', {
      traceSession: vi.fn(() => Promise.resolve({
        target: { header: grandchild.header, live: true, persisted: false },
        ancestors: [
          { header: child.header, live: true, persisted: false },
          { header: owner.header, live: true, persisted: false },
        ],
        descendants: [],
        complete: true,
        root: { header: owner.header, live: true, persisted: false },
      })),
    } as never)

    const response = await api(ctx).sessions.fork(request({ sessionId: grandchild.id }))

    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    expect(attachSession).toHaveBeenCalledWith(response.result.value.sessionId)
    expect(ctx.sessions.get(response.result.value.sessionId)?.header).toMatchObject({
      parentSession: grandchild.id,
      cwd: '/proj',
    })
    expect(ctx.sessions.get(response.result.value.sessionId)?.header.origin).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('forks a persisted subagent without resuming its Agent', async () => {
    const ctx = await composed()
    const sourceId = sid('session-cold-subagent')
    const parentId = sid('session-cold-parent')
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: sourceId,
      createdAt: 1, isSeeded: false,
      cwd: '/proj',
      parentSession: parentId,
      origin: 'subagent',
    }
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1, trigger: { kind: 'message', source: { kind: 'user' } } } },
      {
        type: 'user/message',
        seq: 1,
        time: 2,
        data: createUserMessage({ content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } }),
        surfaceOp: 'append',
      },
      { type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ] as SessionEvent[]
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([header]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([header]),
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === header.id ? header : undefined),
      inspect: () => Promise.resolve({ meta: header, events }),
    } as never)
    ctx.provide('sessionQuery', {
      traceSession: () => Promise.resolve({
        target: { header, live: false, persisted: true },
        ancestors: [],
        descendants: [],
        complete: true,
        root: { header, live: false, persisted: true },
      }),
    } as never)
    const resume = vi.spyOn(ctx.agents, 'resume')

    const response = await api(ctx).sessions.fork(request({ sessionId: sourceId }))

    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    expect(resume).not.toHaveBeenCalled()
    expect(ctx.agents.get(sourceId)).toBeUndefined()
    expect(ctx.sessions.get(response.result.value.sessionId)?.header).toMatchObject({
      parentSession: sourceId,
      cwd: '/proj',
    })
    expect(ctx.sessions.get(response.result.value.sessionId)?.header.origin).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('uses the last completed turn only for omitted and past-end anchors', async () => {
    const ctx = await composed()
    const source = await liveAgent(ctx, 'session-tail', 2, 'open')
    const proxy = api(ctx)
    const expectedTypes = [
      'turn/start', 'user/message', 'turn/end',
      'turn/start', 'user/message', 'turn/end',
      'session/end-seed',
    ]
    const omitted = await proxy.sessions.fork(request({ sessionId: source.id }))
    expect(omitted.result.ok).toBe(true)
    if (omitted.result.ok) {
      expect(ctx.sessions.get(omitted.result.value.sessionId)?.snapshotEvents().map(event => event.type))
        .toEqual(expectedTypes)
    }
    const pastEnd = await proxy.sessions.fork(request({ sessionId: source.id, atSeq: 999 }))
    expect(pastEnd.result.ok).toBe(true)
    if (pastEnd.result.ok) {
      expect(ctx.sessions.get(pastEnd.result.value.sessionId)?.snapshotEvents().map(event => event.type))
        .toEqual(expectedTypes)
    }
    await ctx.fiber.dispose()
  })

  it('cuts through an aborted turn: stopped is closed, not open', async () => {
    const ctx = await composed()
    const source = await liveAgent(ctx, 'session-aborted', 1, 'aborted')
    // What a stopped message's fork button anchors on: the frozen node sits
    // one event before its turn/end, floored client-side to that event's seq.
    const anchor = (source.snapshotEvents().at(-1)?.seq ?? 0) - 1
    const response = await api(ctx).sessions.fork(request({ sessionId: source.id, atSeq: anchor }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    expect(ctx.sessions.get(response.result.value.sessionId)?.snapshotEvents().map(event => event.type)).toEqual([
      'turn/start', 'user/message', 'turn/end',
      'turn/start', 'user/message', 'turn/end',
      'session/end-seed',
    ])
    await ctx.fiber.dispose()
  })

  it('rejects an in-log anchor whose turn is still open', async () => {
    const ctx = await composed()
    const source = await liveAgent(ctx, 'session-open', 1, 'open')
    const anchor = source.snapshotEvents().at(-1)?.seq ?? 0
    const response = await api(ctx).sessions.fork(request({ sessionId: source.id, atSeq: anchor }))
    expect(response.result).toMatchObject({
      ok: false,
      error: { code: 'fork-unavailable', details: { sessionId: source.id } },
    })
    if (!response.result.ok) expect(response.result.error.message).toMatch(/has not completed/)
    await ctx.fiber.dispose()
  })

  it('re-mounts the source session\'s SSH realm and binds the child to the same target', async () => {
    const ctx = await composed()
    const mountedRealms: Array<string | undefined> = []
    ctx.provide('agentPresets', {
      resolve: () => Promise.resolve({ id: 'standard', trust: 'system', path: '/presets/standard/agent.cordis.yml' }),
      mount: (_ctx: Context, _id: string | undefined, realm?: string) => {
        mountedRealms.push(realm)
        return Promise.resolve({ id: 'standard', trust: 'system', path: '/presets/standard/agent.cordis.yml' })
      },
      registerRealm: () => () => {},
    } as never)
    const resolved: number[] = []
    ctx.provide('sshAuthorization', {
      resolve: (targetId: number) => {
        resolved.push(targetId)
        return Promise.resolve({ userId: 7, config: {}, signal: new AbortController().signal })
      },
    } as never)
    const session = ctx.sessions.create(sid('session-ssh-source'), {
      meta: { cwd: '/proj', agentPreset: 'standard', sshTarget: 41 },
    })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'work' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.agents.register({ id: session.id, session, status: 'idle', ctx } as Agent)

    const response = await api(ctx).sessions.fork(request({ sessionId: session.id }))

    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    // The seeded history ran on that host; the fork composes the same
    // subject-scoped realm instead of silently dropping to host tools.
    expect(resolved).toEqual([41])
    expect(mountedRealms).toEqual(['ssh-target/41/u7'])
    expect(ctx.sessions.get(response.result.value.sessionId)?.header.sshTarget).toBe(41)
    await ctx.fiber.dispose()
  })

  it('installs the latest logged model selection before the child can run', async () => {
    const ctx = await composed()
    const source = await liveAgent(ctx, 'session-routed', 1)
    source.append('request/header', {
      header: {
        config: {
          provider: 'inherited-provider',
          model: 'inherited-model',
          reasoningEffort: ReasoningEffortId('high'),
        },
      },
      reason: 'initial',
    })
    const response = await api(ctx).sessions.fork(request({ sessionId: source.id }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    const child = ctx.agents.get(response.result.value.sessionId)
    if (child === undefined) throw new Error('fork did not publish the child agent')
    const assembly = await child.ctx.get('systemPrompt')!.assemble()
    expect(assembly.variables).toMatchObject({
      provider: 'inherited-provider',
      model: 'inherited-model',
    })
    const fallback: LlmCallConfig = { provider: 'default-provider', model: 'default-model' }
    await expect(agentEvents(child.ctx, child).waterfall(
      'agent/request', { turn: 1, step: 0, signal: new AbortController().signal }, () => Promise.resolve(fallback),
    )).resolves.toMatchObject({
      provider: 'inherited-provider',
      model: 'inherited-model',
      reasoningEffort: 'high',
    })
    await ctx.fiber.dispose()
  })

  it('returns list-level child projections and flushes persistence under collaboration authority', async () => {
    const ctx = await composed()
    try {
      await ctx.plugin(SessionProjectionRegistry)
      const markerKey = 'plugin:test-sidechat/forked' as const
      ctx.sessionProjections.register({
        key: 'test/fork-side',
        stateVersion: 1,
        stateSchema: z.boolean(),
        init: () => false,
        apply: (state, event) => pluginRecordOf(event)?.type === markerKey ? true : state,
        wire: { viewSchema: z.boolean(), view: state => state },
      } satisfies ProjectionDefinition<'test/fork-side', boolean>)
      const source = await liveAgent(ctx, 'session-side-source', 1)
      const flushed: SessionId[] = []
      const stopFlush = ctx.on('session/flush', (session) => { flushed.push(session.id) })
      const stopSetup = ctx.on('session/fork-setup', purpose => purpose === 'sidechat'
        ? (agent) => { appendPluginRecord(agent.session, markerKey, { childId: agent.session.id }) }
        : undefined)
      const authority = {
        participant: { userId: 7, scope: { kind: 'project', projectId: 3 } },
        authorize: vi.fn(async () => ({ canWrite: true, visibility: 'project', projectId: 3 })),
        readableSessionIds: vi.fn(async (ids: readonly SessionId[]) => new Set(ids)),
      }
      ctx.provide('collaboration', { capture: () => authority } as never)

      const response = await api(ctx).sessions.fork(request({ sessionId: source.id, forkPurpose: 'sidechat' }))
      expect(response.result.ok).toBe(true)
      if (!response.result.ok) return
      const parsed = sessionForkValueSchema.safeParse(response.result.value)
      expect(parsed.success).toBe(true)
      expect(response.result.value.projections?.values).toMatchObject({ 'test/fork-side': true })
      expect(flushed).toEqual([response.result.value.sessionId])

      // A failing flush logs a warning without losing the already-published child.
      stopFlush()
      const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
      ctx.on('session/flush', () => Promise.reject(new Error('flush transient failure')))
      const second = await api(ctx).sessions.fork(request({ sessionId: source.id, forkPurpose: 'sidechat' }))
      expect(second.result.ok).toBe(true)
      expect(warn).toHaveBeenCalledWith('Could not confirm forked Session persistence.', expect.any(Error))
      stopSetup()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
