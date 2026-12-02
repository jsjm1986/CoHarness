import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { createApiRemoteAgentResolver } from '@deepseek-ai/dsh-api-remotes'
import { SessionAlreadyOwnedError, SessionPersistenceCorruptionError } from '@deepseek-ai/dsh-session-persistence'
import { TypertLookupFailure } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'

const sid = (value: string): SessionId => value as SessionId

function header(id: SessionId): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id, createdAt: 1, isSeeded: false, cwd: '/proj' }
}

async function createContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  return ctx
}

function provideSession(
  ctx: Context,
  meta: SessionHeader,
  inspect: () => Promise<{ meta: SessionHeader; events: SessionEvent[] }>,
): void {
  ctx.provide('sessionPersistence', {
    isPending: () => false,
    stat: (id: SessionId) => Promise.resolve(id === meta.id ? { header: meta, revision: 'pending' } : undefined),
    readHeader: (id: SessionId) => Promise.resolve(id === meta.id ? meta : undefined),
    inspect,
    locate: () => undefined,
  } as never)
}

function stubAgent(ctx: Context, session: Session): Agent {
  return { id: session.id, session, status: 'idle', ctx } as Agent
}

describe('API Remote Agent resolver races', () => {
  it('keeps a detached pending session discoverable by its identity', async () => {
    const ctx = await createContext()
    const sessionId = sid('pending-cold')
    const meta = header(sessionId)
    try {
      const inspect = vi.fn(async () => ({ meta, events: [] }))
      provideSession(ctx, meta, inspect)
      vi.spyOn(ctx.sessionPersistence, 'isPending').mockReturnValue(true)
      const readHeader = vi.spyOn(ctx.sessionPersistence, 'readHeader').mockResolvedValue(undefined)
      const onResumed = vi.fn()
      const agent = stubAgent(ctx, ctx.sessions.prepare(sessionId, { meta: { cwd: '/proj' } }))
      const handle = { agent, dispose: async () => {}, tryDisposeIdle: async () => false }
      vi.spyOn(ctx.agents, 'resume').mockImplementation(async () => {
        await ctx.agents.register(agent)
        return handle
      })

      await expect(createApiRemoteAgentResolver(ctx, { onResumed }).agentFor(sessionId)).resolves.toEqual({ agent })
      expect(inspect).toHaveBeenCalledExactlyOnceWith(sessionId)
      expect(readHeader).not.toHaveBeenCalled()
      expect(onResumed).toHaveBeenCalledExactlyOnceWith(handle)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps unreadable session headers outside the resume candidates', async () => {
    const ctx = await createContext()
    const sessionId = sid('corrupt-cold')
    const meta = header(sessionId)
    try {
      const inspect = vi.fn(async () => ({ meta, events: [] }))
      provideSession(ctx, meta, inspect)
      vi.spyOn(ctx.sessionPersistence, 'readHeader')
        .mockRejectedValueOnce(new SessionPersistenceCorruptionError('invalid stored header', {}))
        .mockRejectedValueOnce(new Error('storage unavailable'))
      const resolver = createApiRemoteAgentResolver(ctx, {})

      await expect(resolver.agentFor(sessionId)).resolves.toMatchObject({ error: { code: 'session-not-found' } })
      await expect(resolver.agentFor(sessionId)).resolves.toMatchObject({ error: { code: 'internal' } })
      expect(inspect).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('retains a shared cold resume handle once and fences its whole lookup from removal', async () => {
    const ctx = await createContext(), sessionId = sid('owned-cold-resume')
    const meta = header(sessionId), entered = Promise.withResolvers<undefined>(), proceed = Promise.withResolvers<undefined>()
    provideSession(ctx, meta, async () => { entered.resolve(undefined); await proceed.promise; return { meta, events: [] } })
    const handle = { agent: stubAgent(ctx, ctx.sessions.prepare(sessionId, { meta: { cwd: '/proj' } })), dispose: async () => {}, tryDisposeIdle: async () => false }
    const resume = vi.spyOn(ctx.agents, 'resume').mockImplementation(async () => {
      await ctx.agents.register(handle.agent)
      return handle
    })
    const onResumed = vi.fn()
    const readHeader = vi.spyOn(ctx.sessionPersistence, 'readHeader')
    const resolver = createApiRemoteAgentResolver(ctx, { onResumed })
    try {
      const first = resolver.agentFor(sessionId), second = resolver.agentFor(sessionId)
      await entered.promise
      expect(() => ctx.agents.reserveRemoval([sessionId])).toThrow('pending lifecycle')
      proceed.resolve(undefined)
      expect(await first).toEqual({ agent: handle.agent })
      expect(await second).toEqual({ agent: handle.agent })
      expect(resume).toHaveBeenCalledOnce()
      expect(readHeader).toHaveBeenCalledExactlyOnceWith(sessionId, undefined)
      expect(onResumed).toHaveBeenCalledExactlyOnceWith(handle)
      using _removal = ctx.agents.reserveRemoval([sessionId])
      const denied = await resolver.agentFor(sessionId)
      expect(denied).toMatchObject({ error: { code: 'internal' } })
      if ('error' in denied) expect(denied.error.message).toContain('being removed')
    } finally { proceed.resolve(undefined); await ctx.fiber.dispose() }
  })

  it('maps an inspected session without a cwd to session-not-found', async () => {
    const ctx = await createContext()
    const sessionId = sid('missing-after-inspect')
    const meta = header(sessionId)
    provideSession(ctx, meta, () => Promise.resolve({
      meta: { ...meta, cwd: undefined } as unknown as SessionHeader,
      events: [],
    }))

    const result = await createApiRemoteAgentResolver(ctx, {}).agentFor(sessionId)

    expect(result).toMatchObject({ error: { code: 'session-not-found', details: { sessionId } } })
    await ctx.fiber.dispose()
  })

  it('resumes through a concurrently attached ordinary Session without optional defaults', async () => {
    const ctx = await createContext()
    const sessionId = sid('ordinary-attach-race')
    const meta = header(sessionId)
    let published: Session | undefined
    provideSession(ctx, meta, () => {
      published = ctx.sessions.create(sessionId, { meta: { cwd: '/proj' } })
      return Promise.resolve({ meta, events: [] })
    })
    const resume = vi.spyOn(ctx.agents, 'resume').mockImplementation(async () => {
      if (published === undefined) throw new Error('Session was not published')
      const agent = stubAgent(ctx, published)
      await ctx.agents.register(agent)
      return { agent, dispose: () => Promise.resolve(), tryDisposeIdle: async () => false }
    })

    const result = await createApiRemoteAgentResolver(ctx, {}).agentFor(sessionId)

    expect(result).toMatchObject({ agent: { id: sessionId } })
    expect(resume).toHaveBeenCalledWith({ resumeSessionId: sessionId })
    await ctx.fiber.dispose()
  })

  it('rejects a subagent Session published after durable inspection', async () => {
    const ctx = await createContext()
    const sessionId = sid('owned-attach-race')
    const meta = header(sessionId)
    provideSession(ctx, meta, () => {
      ctx.sessions.create(sessionId, { meta: { cwd: '/proj', origin: 'subagent' } })
      return Promise.resolve({ meta, events: [] })
    })
    const resume = vi.spyOn(ctx.agents, 'resume')

    const result = await createApiRemoteAgentResolver(ctx, {}).agentFor(sessionId)

    expect(result).toMatchObject({ error: { code: 'agent-busy' } })
    expect(resume).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('reclassifies failed resumes after a live or attached subagent wins publication', async () => {
    for (const winner of ['agent', 'session'] as const) {
      const ctx = await createContext()
      const sessionId = sid(`owned-${winner}-resume-race`)
      const meta = header(sessionId)
      provideSession(ctx, meta, () => Promise.resolve({ meta, events: [] }))
      vi.spyOn(ctx.agents, 'resume').mockImplementationOnce(async () => {
        const session = ctx.sessions.create(sessionId, { meta: { cwd: '/proj', origin: 'subagent' } })
        if (winner === 'agent') await ctx.agents.register(stubAgent(ctx, session))
        throw new Error('session id already published')
      })

      const result = await createApiRemoteAgentResolver(ctx, {}).agentFor(sessionId)

      expect(result).toMatchObject({ error: { code: 'agent-busy' } })
      await ctx.fiber.dispose()
    }
  })

  it('maps a held Session writer to session-writer-held without reclassifying other resume failures', async () => {
    const ctx = await createContext()
    const sessionId = sid('writer-held-resume')
    const meta = header(sessionId)
    provideSession(ctx, meta, () => Promise.resolve({ meta, events: [] }))
    const resume = vi.spyOn(ctx.agents, 'resume')
      .mockRejectedValue(new SessionAlreadyOwnedError(sessionId))

    const resolver = createApiRemoteAgentResolver(ctx, {}).agentFor
    await expect(resolver(sessionId)).resolves.toMatchObject({
      error: { code: 'session-writer-held', details: { sessionId } },
    })

    resume.mockRejectedValue(new Error('unrelated failure'))
    await expect(resolver(sessionId)).resolves.toMatchObject({ error: { code: 'internal' } })
    await ctx.fiber.dispose()
  })

  it('uses the shared cold-resume policy for the Agent Host Context', async () => {
    const ctx = await createContext()
    const sessionId = sid('context-cold-resume')
    const meta = header(sessionId)
    let published: Session | undefined
    provideSession(ctx, meta, () => {
      published = ctx.sessions.create(sessionId, { meta: { cwd: '/proj' } })
      return Promise.resolve({ meta, events: [] })
    })
    const agentCtx = ctx.extend()
    vi.spyOn(ctx.agents, 'resume').mockImplementation(async () => {
      if (published === undefined) throw new Error('Session was not published')
      const agent = stubAgent(agentCtx, published)
      await ctx.agents.register(agent)
      return { agent, dispose: () => Promise.resolve(), tryDisposeIdle: async () => false }
    })
    const defaultProvider = ctx.typert.contexts.getHost('agent')
    createApiRemoteAgentResolver(ctx, {})
    await vi.waitFor(() => { expect(ctx.typert.contexts.getHost('agent')).not.toBe(defaultProvider) })
    const provider = ctx.typert.contexts.getHost('agent')
    if (provider === undefined) throw new Error('Agent Host Context provider was not mounted')

    await expect(provider.resolve(sessionId)).resolves.toBe(agentCtx)
    await ctx.fiber.dispose()
  })

  it('applies the subagent ownership fence to the Agent Host Context', async () => {
    const ctx = await createContext()
    const sessionId = sid('context-owned-subagent')
    const session = ctx.sessions.create(sessionId, { meta: { cwd: '/proj', origin: 'subagent' } })
    await ctx.agents.register(stubAgent(ctx.extend(), session))
    const defaultProvider = ctx.typert.contexts.getHost('agent')
    createApiRemoteAgentResolver(ctx, {})
    await vi.waitFor(() => { expect(ctx.typert.contexts.getHost('agent')).not.toBe(defaultProvider) })
    const provider = ctx.typert.contexts.getHost('agent')
    if (provider === undefined) throw new Error('Agent Host Context provider was not mounted')

    const resolution = provider.resolve(sessionId)
    await expect(resolution).rejects.toBeInstanceOf(TypertLookupFailure)
    await expect(resolution).rejects.toMatchObject({ failure: { code: 'agent-busy' } })
    await ctx.fiber.dispose()
  })
})
