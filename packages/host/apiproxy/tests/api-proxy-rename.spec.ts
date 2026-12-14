/**
 * sessions.rename delegation through the composed SessionTitleService. The
 * agent factory is a structural stub whose createAgent forwards seed/meta into
 * the real SessionStore, and whose resume never runs (every source here is
 * already attached). Cold-session resolution is the shared `agentFor` path —
 * api-proxy-cold.spec.ts owns the resume evidence for every unary that rides
 * it, rename included.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'

const sid = (id: string): SessionId => id as SessionId

let nextRpc = 1
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`fr-${String(nextRpc++)}`), payload }
}

async function composed(withTitles = true): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  if (withTitles) {
    await ctx.plugin(SessionTitleService, { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 40 })
  }
  // Store-backed structural factory: create builds the session with the
  // forwarded seed/meta (the store validates the balanced prefix) and
  // registers an idle agent stub over it.
  ctx.agents.setFactory({
    createAgent: async (ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> => {
      const session = ctx.sessions.create(options.sessionId, {
        ...options.seed === undefined ? {} : { seed: [...options.seed] },
        ...options.meta === undefined ? {} : { meta: options.meta },
      })
      const agent = { id: session.id, session, status: 'idle', ctx: ownerCtx } as Agent
      await ctx.agents.register(agent)
      return { agent, dispose: () => Promise.resolve() , tryDisposeIdle: async () => false }
    },
    resume: () => Promise.reject(new Error('resume must not run: every source is attached')),
  })
  return ctx
}

/** Register one live agent whose log holds `turns` completed turns. */
async function liveAgent(ctx: Context, id: string, turns: number): Promise<Session> {
  const session = ctx.sessions.create(sid(id), { meta: { cwd: '/proj' } })
  for (let turn = 1; turn <= turns; turn++) {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `prompt ${String(turn)}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  await ctx.agents.register({ id: session.id, session, status: 'idle', ctx } as Agent)
  return session
}

const api = (ctx: Context) => createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

describe('sessions.rename', () => {
  it.each([
    ['x'.repeat(40) + ' (1)', 'x'.repeat(36) + ' (1)'],
    ['章'.repeat(13) + '（10）', '章'.repeat(10) + '（10）'],
    ['🌱'.repeat(10) + '(12)', '🌱'.repeat(9) + '(12)'],
    ['Short (2)', 'Short (2)'],
    ['🌱 (' + '2'.repeat(38) + ')', '(' + '2'.repeat(38) + ')'],
    ['🌱(' + '2'.repeat(36) + ')', '(' + '2'.repeat(36) + ')'],
  ])('keeps the whole fork number within the configured byte limit for %s', async (title, expected) => {
    const ctx = await composed()
    const source = await liveAgent(ctx, 'fork-number', 1)
    const result = await api(ctx).sessions.rename(request({ sessionId: source.id, title, preserveForkNumber: true }))
    expect(result.result).toMatchObject({ ok: true, value: { title: expected } })
  })

  it('keeps manual title truncation and declines a fork number longer than the title budget', async () => {
    const ctx = await composed()
    const source = await liveAgent(ctx, 'fork-oversize', 1)
    const title = 'x'.repeat(40) + '(' + '1'.repeat(39) + ')'
    const manual = await api(ctx).sessions.rename(request({ sessionId: source.id, title }))
    expect(manual.result).toMatchObject({ ok: true, value: { title: 'x'.repeat(40) } })
    const fork = await api(ctx).sessions.rename(request({ sessionId: source.id, title, preserveForkNumber: true }))
    expect(fork.result).toMatchObject({ ok: false, error: { code: 'title-invalid' } })
  })


  it('accepts through the composed title service: normalized user-source event, echoed seq', async () => {
    const ctx = await composed()
    const source = await liveAgent(ctx, 'session-rename', 1)

    const renamed = await api(ctx).sessions.rename(request({ sessionId: source.id, title: '  new   name  ' }))
    expect(renamed.result.ok).toBe(true)
    if (!renamed.result.ok) return
    expect(renamed.result.value.title).toBe('new name')
    const event = source.snapshotEvents().findLast(item => item.type === 'session/title')
    expect(event?.seq).toBe(renamed.result.value.seq)
    expect(event?.data).toMatchObject({ title: 'new name', source: { kind: 'user' } })
  })

  it('reports an accepted title whose save could not be confirmed', async () => {
    const ctx = await composed()
    const source = await liveAgent(ctx, 'rename-checkpoint', 1)
    ctx.on('session/flush', () => { throw new Error('temporary failure') })
    const response = await api(ctx).sessions.rename(request({ sessionId: source.id, title: 'Updated' }))
    const message: unknown = expect.stringContaining('saving it could not be confirmed')
    expect(response.result).toMatchObject({
      ok: false, error: { code: 'internal', message },
    })
    expect(source.snapshotEvents().at(-1)?.data).toMatchObject({ title: 'Updated' })
  })

  it('maps only an empty-normalizing title to title-invalid, with a presentable message', async () => {
    const ctx = await composed()
    const source = await liveAgent(ctx, 'session-rename-bad', 1)

    // U+200B passes a client-side trim gate but normalizes to empty host-side.
    const response = await api(ctx).sessions.rename(request({ sessionId: source.id, title: ' ​ ' }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) {
      expect(response.result.error).toMatchObject({
        code: 'title-invalid',
        details: { sessionId: source.id },
      })
      // The message renders verbatim in the rename dialog's alert.
      expect(response.result.error.message).toBe('session title must contain visible characters')
    }
  })

  it('maps a non-validation rename failure (stale session object) to internal, not title-invalid', async () => {
    const ctx = await composed()
    // The registered agent holds a session object from another store: the
    // title service's liveness check throws a plain Error, which must not
    // read as the user's fault.
    const foreign = await composed(false)
    const stale = await liveAgent(foreign, 'session-rename-stale', 1)
    await ctx.agents.register({ id: stale.id, session: stale, status: 'idle', ctx } as Agent)

    const response = await api(ctx).sessions.rename(request({ sessionId: stale.id, title: 'name' }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('internal')
  })

  it('answers internal when the composition mounts no session-title service', async () => {
    const ctx = await composed(false)
    const source = await liveAgent(ctx, 'session-no-titles', 1)

    const response = await api(ctx).sessions.rename(request({ sessionId: source.id, title: 'name' }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) {
      expect(response.result.error.code).toBe('internal')
      expect(response.result.error.message).toMatch(/mounts no session-title service/)
    }
  })
})
