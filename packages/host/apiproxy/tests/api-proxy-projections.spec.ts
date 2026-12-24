/**
 * Projection carrier paths of the host ApiProxy: the history tail page's
 * projections block reads the registry's watermark snapshot (asOfSeq = last
 * event seq, one consistent cut); loadOlder pages never carry the block; a
 * composition without the registry serves histories without it; a disposed
 * registration's key leaves subsequent responses; and every unit change is
 * pushed to mux consumers as a session/projection frame minted here.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { turnBoundaryProjectionDefinition } from '@deepseek-ai/dsh-agent-loop'
import { muxFrameSchema } from '../src/api/events.schema.ts'
import { withHistoryContext } from '../src/history-context.ts'
import { historyIndexFromEvents } from '../src/history-index.ts'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { MuxFrame, RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy, InProcessApiClient, toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'
import { sessionBackedInbox, unsupportedInbox } from '../../../core/agent-loop/tests/inbox-helpers.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    'test/last-user': LastUserState
    'test/internal-count': number
  }
  interface SessionProjectionMap {
    'test/last-user': { text: string } | null
  }
}

let nextRpc = 1
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`proj-${String(nextRpc++)}`), payload }
}

/** Whole-value unit folding the latest user/message text; null before the first. */
type LastUserState = { text: string } | null
const lastUserUnit = () => ({
  key: 'test/last-user',
  stateSchema: z.union([z.object({ text: z.string() }), z.null()]),
  init: () => null,
  apply: (state, event) => (event.type === 'user/message'
    ? { text: (event.data.content[0] as { text?: string }).text ?? '' }
    : state),
  wire: {
    viewSchema: z.union([z.object({ text: z.string() }), z.null()]),
    view: state => state,
  },
  stateVersion: 1,
}) satisfies ProjectionDefinition<'test/last-user', LastUserState>

const internalCountUnit = () => ({
  key: 'test/internal-count',
  stateSchema: z.number().int().nonnegative(),
  init: () => 0,
  apply: (state: number) => state + 1,
  stateVersion: 1,
}) satisfies ProjectionDefinition<'test/internal-count', number>

async function harness(withRegistry: boolean, status: Agent['status'] = 'idle'): Promise<{ ctx: Context; session: Session }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(AgentRegistry)
  if (withRegistry) await ctx.plugin(SessionProjectionRegistry)
  const session = ctx.sessions.create()
  // The gateway reads both the session and durable inbox baseline.
  const agent = { id: session.id, session, inbox: unsupportedInbox(), status, ctx } as Agent
  sessionBackedInbox(agent)
  await ctx.agents.register(agent)
  return { ctx, session }
}

/** Append `count` user messages so the log has paginable message boundaries. */
function seedMessages(session: Session, count: number): void {
  for (let i = 0; i < count; i++) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `m${i}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
}

const api = (ctx: Context) => createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

describe('session.historyIndex previews', () => {
  it('stops at 160 normalized code points and skips unselected messages when sampling turns', () => {
    const readUnused = vi.fn(() => 'unused text')
    const unused: ContentBlock = { type: 'text', get text() { return readUnused() } }
    const start = (seq: number, turn: number): SessionEvent<'turn/start'> =>
      ({ type: 'turn/start', seq: SessionSeq(seq), time: seq, data: { turn } })
    const user = (seq: number, content: ContentBlock[]): SessionEvent<'user/message'> => ({
      type: 'user/message', seq: SessionSeq(seq), time: seq, surfaceOp: 'append',
      data: { ...createUserMessage({ content: [], source: { kind: 'user' } }), content },
    })
    const answer = (seq: number, content: ContentBlock[]): SessionEvent<'assistant/message'> => ({
      type: 'assistant/message', seq: SessionSeq(seq), time: seq, surfaceOp: 'append',
      data: { turn: 1, step: seq, stream: [], message: {
        ...createAssistantMessage({ content: [], source: { provider: 'test', model: 'test' } }), content,
      } },
    })
    const events = [
      start(0, 1),
      user(1, [{ type: 'text', text: '  甲\n' }, { type: 'text', text: '乙\t  ' + '🧰'.repeat(156) }, unused]),
      user(2, [unused]), answer(3, [unused]),
      answer(4, [{ type: 'text', text: 'a'.repeat(159) }, { type: 'text', text: 'b' }]),
      start(5, 2), user(6, [unused]),
      start(7, 3), user(8, [{ type: 'text', text: '  final' + ' '.repeat(2_000) + '  message  ' }]),
    ]
    expect(historyIndexFromEvents(events, 'r1', 2)).toEqual({
      revision: 'r1', asOfSeq: 8, totalTurns: 3, truncated: true,
      items: [
        { turn: 1, startSeq: 0, endSeq: 4, prompt: '甲 乙 ' + '🧰'.repeat(156), response: 'a'.repeat(159) + ' ' },
        { turn: 3, startSeq: 7, endSeq: 8, prompt: 'final message' },
      ],
    })
    expect(historyIndexFromEvents(events, 'r1', 1).items.map(item => item.turn)).toEqual([1])
    expect(readUnused).not.toHaveBeenCalled()
    const emoji = '🧰'.repeat(82)
    expect(historyIndexFromEvents([start(0, 1), user(1, [
      { type: 'text', text: ' '.repeat(5_000) },
      { type: 'text', text: emoji },
      { type: 'text', text: 'finished' },
    ])], 'r2').items[0]?.prompt).toBe(emoji + ' finished')
  })
})

describe('session.history projections block', () => {
  it('sends one timing update per turn boundary even with many model steps', async () => {
    const { ctx, session } = await harness(true)
    const registry = ctx.sessionProjections
    registry.register(turnBoundaryProjectionDefinition)
    const emitted: number[] = []
    const dispose = registry.onChanged((_session, key, _value, seq) => {
      if (key === 'turnBoundary') emitted.push(seq)
    })
    try {
      expect(registry.snapshot(session).values.turnBoundary).toBeNull()
      const start = session.append('turn/start', { turn: 1 })
      for (let step = 1; step <= 100; step++) {
        session.append('step/start', { turn: 1, step })
        session.append('step/end', { turn: 1, step })
      }
      const end = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      expect(emitted).toEqual([start.seq, end.seq])
      const definition = turnBoundaryProjectionDefinition
      const empty = definition.init()
      expect(definition.apply(empty, end)).toBe(empty)
      const active = definition.apply(empty, start)
      expect(definition.apply(active, { ...end, data: { ...end.data, turn: 2 } })).toBe(active)
      const closed = definition.apply(active, { ...end, time: start.time - 1 })
      expect(closed.timing?.totalMs).toBe(0)
      expect(definition.apply(closed, end)).toBe(closed)
    } finally {
      dispose()
      await ctx.fiber.dispose()
    }
  })

  it('carries the whole run on a clipped tail, refreshing time on cache hits without loading more events', async () => {
    const { ctx, session } = await harness(true)
    ctx.sessionProjections.register(turnBoundaryProjectionDefinition)
    const gateway = api(ctx)
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000)
    try {
      session.append('turn/start', { turn: 1 })
      now.mockReturnValue(15_000)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      now.mockReturnValue(100_000)
      session.append('turn/start', { turn: 2 })
      seedMessages(session, 210)
      const tail = async () => {
        const { result } = await gateway.sessions.history(request({ sessionId: session.id, detail: 'conversation', maxMessages: 1 }))
        if (!result.ok) throw new Error('tail read failed')
        expect(result.value.hasMore).toBe(true)
        expect(result.value.events.some(row => row.event.type === 'turn/start')).toBe(false)
        return result.value.projections
      }
      now.mockReturnValue(142_000)
      const reads = vi.spyOn(ctx.sessionProjections, 'snapshot')
      const first = await tail()
      const initialReads = reads.mock.calls.length
      expect(first?.values.turnBoundary).toEqual({ turn: 2, startSeq: 2, startedAt: 100_000, totalMs: 5_000 })
      now.mockReturnValue(167_000)
      const later = await tail()
      expect(first?.serverNow).toBe(142_000)
      expect(later?.serverNow).toBe(167_000)
      expect(later?.asOfSeq).toBe(first?.asOfSeq)
      expect(later?.values).toEqual(first?.values)
      expect(reads).toHaveBeenCalledTimes(initialReads)
      const list = await gateway.sessions.list(request({}))
      if (!list.result.ok) throw new Error('list failed')
      const row = list.result.value.items.find(item => item.sessionId === session.id)
      expect(row?.projections?.values).not.toHaveProperty('turnBoundary')
      session.append('turn/end', { turn: 2, reason: { kind: 'interrupted' } })
      const settled = await tail()
      expect(settled?.serverNow).toBeUndefined()
      expect(settled?.values.turnBoundary).toEqual({
        turn: 2, startSeq: 2, startedAt: 100_000, totalMs: 72_000, endedAt: 167_000,
      })
    } finally {
      now.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('references opening human messages and the preceding final answer only on a clipped conversation read', async () => {
    const { ctx, session } = await harness(true, 'running')
    ctx.sessionProjections.register(turnBoundaryProjectionDefinition)
    const gateway = api(ctx)
    const client = new InProcessApiClient(toFetchHandler(gateway))
    const sessionId = session.id
    try {
      const first = session.append('turn/start', { turn: 1 })
      seedMessages(session, 1)
      const reply = session.append('assistant/message', {
        turn: 1, step: 1, stream: [], message: createAssistantMessage({
          content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: '答🧰'.repeat(200) }],
          source: { provider: 'test', model: 'test' },
        }),
      }, { surfaceOp: 'append' })
      const end = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const current = session.append('turn/start', { turn: 2 })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'injected' }], source: { kind: 'fixture' },
      }), { surfaceOp: 'append' })
      const opening = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '  Human  question  ' }], source: { kind: 'user', rpcId: RpcId('opening') },
      }), { surfaceOp: 'append' })
      seedMessages(session, 5)
      const read = async (detail: 'full' | 'conversation', maxMessages: number) => {
        const { result } = await client.sessions.history({ sessionId, detail, maxMessages })
        if (!result.ok) throw new Error(result.error.message)
        return result.value.projections?.historyContext
      }
      const clipped = await read('conversation', 1)
      expect(clipped).toEqual({
        turn: 2, startSeq: current.seq, prompt: { seq: opening.seq, text: 'Human question', rpcId: 'opening' },
        previous: {
          turn: 1, startSeq: first.seq, endSeq: end.seq,
          prompt: { seq: first.seq + 1, text: 'm0' },
          response: { seq: reply.seq, text: '答🧰'.repeat(120) },
        },
      })
      expect(await read('conversation', 1)).toEqual(clipped)
      const { result: index } = await client.sessions.historyIndex({ sessionId })
      if (!index.ok) throw new Error(index.error.message)
      expect(index.value.items).toEqual([
        { turn: 1, startSeq: first.seq, endSeq: end.seq, prompt: 'm0', response: '答🧰'.repeat(80) },
        { turn: 2, startSeq: current.seq, endSeq: session.seq - 1, prompt: 'Human question' },
      ])
      expect(await read('conversation', 50)).toBeUndefined()
      expect(await read('full', 1)).toBeUndefined()
      expect(ctx.sessionProjections.snapshot(session)).not.toHaveProperty('historyContext')
      const list = await client.sessions.list({})
      expect(JSON.stringify(list.result)).not.toContain('historyContext')
      session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      expect(await read('conversation', 1)).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('leaves unavailable text out of history previews, including tagged reasoning and tool instructions', async () => {
    const { ctx, session } = await harness(true)
    const registry = ctx.sessionProjections
    registry.register(turnBoundaryProjectionDefinition)
    try {
      const blank = registry.snapshot(session)
      expect(withHistoryContext(blank, [], undefined)).toBe(blank)
      expect(withHistoryContext(blank, [], registry.stateOf(session, 'turnBoundary'))).toBe(blank)
      const events = []
      const samples: ContentBlock[][] = [
        [{ type: 'text', text: '<think>redacted</think>Not an excerpt' }],
        [{ type: 'reasoning', text: 'not an answer' }],
        [{ type: 'text', text: '  ' }],
        [{ type: 'text', text: 'in progress' }, { type: 'tool-call', name: 'bash', id: ToolCallId('call'), arguments: '{}' }],
        [{ type: 'text', text: 'interrupted answer' }],
      ]
      for (const [index, content] of samples.entries()) {
        const turn = index * 2 + 1
        events.push(session.append('turn/start', { turn }))
        events.push(session.append('user/message', createUserMessage({
          content: [], source: { kind: 'user' },
        }), { surfaceOp: 'append' }))
        if (index === 0) {
          const boundary = registry.stateOf(session, 'turnBoundary')
          // A checkpoint position by itself is insufficient to supply text.
          expect(withHistoryContext(registry.snapshot(session), [], boundary).historyContext)
            .toEqual({ turn, startSeq: events[0]?.seq })
        }
        events.push(session.append('assistant/message', {
          turn, step: 1, stream: [], message: createAssistantMessage({
            content, source: { provider: 'test', model: 'test' },
          }), ...(turn === 9 ? { interrupted: true as const } : {}),
        }, { surfaceOp: 'append' }))
        events.push(session.append('turn/end', { turn, reason: { kind: 'completed' } }))
        const state = registry.stateOf(session, 'turnBoundary')
        const start = session.append('turn/start', { turn: turn + 1 })
        events.push(start)
        const projection = registry.stateOf(session, 'turnBoundary')
        const context = withHistoryContext(registry.snapshot(session), events, projection).historyContext
        expect(context).toEqual({ turn: turn + 1, startSeq: start.seq, previous: {
          turn, startSeq: state?.timing?.startSeq, endSeq: start.seq - 1,
        } })
        expect(historyIndexFromEvents(events, 'r1').items.at(-2)).toEqual({
          turn, startSeq: state?.timing?.startSeq, endSeq: start.seq - 1,
        })
        events.push(session.append('turn/end', { turn: turn + 1, reason: { kind: 'completed' } }))
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('previews the body of a message forwarded from another conversation without its sender header', async () => {
    const { ctx, session } = await harness(true)
    const registry = ctx.sessionProjections
    registry.register(turnBoundaryProjectionDefinition)
    try {
      const rpcId = 'thread-message-MESSAGE-1'
      const events = [
        session.append('turn/start', { turn: 1 }),
        session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: '【来自其他对话】sender' }, { type: 'text', text: 'forwarded body' }],
          source: { kind: 'user', rpcId: RpcId(rpcId) },
        }), { surfaceOp: 'append' }),
      ]
      const { historyContext } = withHistoryContext(registry.snapshot(session), events, registry.stateOf(session, 'turnBoundary'))
      expect(historyContext?.prompt).toMatchObject({ text: 'forwarded body', rpcId })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('serves the unit value on the tail page with asOfSeq = last event seq', async () => {
    const { ctx, session } = await harness(true)
    ctx.sessionProjections.register(lastUserUnit())
    seedMessages(session, 3)
    const response = await api(ctx).sessions.history(request({ sessionId: session.id }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) throw new Error('unreachable')
    const { events, projections } = response.result.value
    expect(projections).toBeDefined()
    expect(projections?.asOfSeq).toBe(session.seq - 1)
    expect(projections?.values['test/last-user']).toEqual({ text: 'm2' })
    // asOfSeq IS the window tail: the last served event carries it.
    expect(events.at(-1)?.event.seq).toBe(projections?.asOfSeq)
  })

  it('omits stopped views and host failure metadata from direct history and list responses', async () => {
    const { ctx, session } = await harness(true)
    const failure = new Error('private fold failure')
    ctx.sessionProjections.register({ ...lastUserUnit(), apply: () => { throw failure } })
    ctx.sessionProjections.register(internalCountUnit())
    const proxy = api(ctx)
    seedMessages(session, 1)
    const host = ctx.sessionProjections.getProjections(session)
    expect(host.error).toBe(failure)
    expect(host.meta['test/internal-count']?.registered).toBe(true)
    const history = await proxy.sessions.history(request({ sessionId: session.id }))
    const listing = await proxy.sessions.list(request({}))
    if (!history.result.ok || !listing.result.ok) throw new Error('session read failed')
    const row = listing.result.value.items.find(item => item.sessionId === session.id)
    for (const block of [history.result.value.projections, row?.projections]) {
      expect(block?.asOfSeq).toBe(session.seq - 1)
      expect(block).not.toHaveProperty('meta')
      expect(block).not.toHaveProperty('error')
      expect(block?.values).not.toHaveProperty('test/last-user')
      expect(block?.values.sessionListMetadata?.blank).toBe(false)
    }
  })

  it('publishes the attachments imageLimits as a constant unit while both seams are composed', async () => {
    const { ctx, session } = await harness(true)
    const limits = {
      maxImageBytes: 5 * 1024 * 1024,
      maxImagesPerMessage: 20,
      maxMessageImageBytes: 100 * 1024 * 1024,
      maxImagePixels: 40_000_000,
      maxImageDimension: 2000,
      mediaTypes: ['image/png'] as const,
    }
    await ctx.plugin(class extends AttachmentStore {
      readonly imageLimits = limits
      validateImage(): Promise<void> { return Promise.resolve() }
      saveImage(): Promise<never> { return Promise.reject(new Error('unused')) }
      readImage(): Promise<never> { return Promise.reject(new Error('unused')) }
    })
    const gateway = api(ctx)
    seedMessages(session, 2)
    const response = await gateway.sessions.history(request({ sessionId: session.id }))
    if (!response.result.ok) throw new Error('history failed')
    expect(response.result.value.projections?.values['imageLimits']).toEqual(limits)
    // Constant unit: appending events must never broadcast an imageLimits frame.
    await new Promise(resolve => setTimeout(resolve, 0))
    const abort = new AbortController()
    const stream = gateway.events.mux({ rpcId: RpcId('t-limits-mux'), payload: {} }, abort.signal)
    const frames: MuxFrame[] = []
    const drained = (async () => {
      for await (const envelope of stream) {
        frames.push(envelope.payload)
        if (frames.some(f => f.type === 'session/event')) abort.abort()
      }
    })()
    seedMessages(session, 1)
    await drained
    expect(frames).toContainEqual(expect.objectContaining({ type: 'session/event', sessionId: session.id }))
    expect(frames.some(f => f.type === 'session/projection' && f.key === 'imageLimits')).toBe(false)
  })

  it('leaves the imageLimits key absent while no attachment service is composed', async () => {
    const { ctx, session } = await harness(true)
    seedMessages(session, 1)
    const response = await api(ctx).sessions.history(request({ sessionId: session.id }))
    if (!response.result.ok) throw new Error('history failed')
    expect(response.result.value.projections).toBeDefined()
    expect('imageLimits' in (response.result.value.projections?.values ?? {})).toBe(false)
  })

  it('never carries the block on loadOlder pages (beforeSeq present)', async () => {
    const { ctx, session } = await harness(true)
    ctx.sessionProjections.register(lastUserUnit())
    seedMessages(session, 5)
    const older = await api(ctx).sessions.history(request({ sessionId: session.id, beforeSeq: 3, maxMessages: 2 }))
    expect(older.result.ok).toBe(true)
    if (!older.result.ok) throw new Error('unreachable')
    expect('projections' in older.result.value).toBe(false)
  })

  it('reuses an unchanged conversation tail and invalidates it when projections change', async () => {
    const { ctx, session } = await harness(true)
    const dispose = ctx.sessionProjections.register(lastUserUnit())
    seedMessages(session, 1)
    const proxy = api(ctx)
    const snapshot = vi.spyOn(ctx.sessionProjections, 'snapshot')

    const first = await proxy.sessions.history(request({ sessionId: session.id, detail: 'conversation' }))
    const callsAfterFirst = snapshot.mock.calls.length
    const second = await proxy.sessions.history(request({ sessionId: session.id, detail: 'conversation' }))
    expect(first.result).toEqual(second.result)
    expect(snapshot).toHaveBeenCalledTimes(callsAfterFirst)

    ctx.emit('tools/change')
    const afterTools = await proxy.sessions.history(request({ sessionId: session.id, detail: 'conversation' }))
    expect(afterTools.result).toEqual(first.result)
    expect(snapshot).toHaveBeenCalledTimes(callsAfterFirst + 1)

    dispose()
    const third = await proxy.sessions.history(request({ sessionId: session.id, detail: 'conversation' }))
    expect(third.result.ok).toBe(true)
    if (!third.result.ok) throw new Error('unreachable')
    expect('test/last-user' in (third.result.value.projections?.values ?? {})).toBe(false)
    expect(snapshot).toHaveBeenCalledTimes(callsAfterFirst + 2)

    seedMessages(session, 1)
    const fourth = await proxy.sessions.history(request({ sessionId: session.id, detail: 'conversation' }))
    expect(fourth.result.ok).toBe(true)
    if (!fourth.result.ok) throw new Error('unreachable')
    expect(fourth.result.value.events.length).toBeGreaterThan(third.result.value.events.length)
  })

  it('serves no block when the composition has no projection registry', async () => {
    const { ctx, session } = await harness(false)
    seedMessages(session, 2)
    const response = await api(ctx).sessions.history(request({ sessionId: session.id }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) throw new Error('unreachable')
    expect('projections' in response.result.value).toBe(false)
  })

  it('never exposes a host-only unit through history, listing, or push frames', async () => {
    const { ctx, session } = await harness(true)
    ctx.sessionProjections.register(internalCountUnit())
    const proxy = api(ctx)
    await new Promise(resolve => setTimeout(resolve, 0))
    const abort = new AbortController()
    const frames: MuxFrame[] = []
    const drained = (async () => {
      for await (const envelope of proxy.events.mux({ rpcId: RpcId('t-host-only-mux'), payload: {} }, abort.signal)) {
        frames.push(envelope.payload)
        if (envelope.payload.type === 'session/event') abort.abort()
      }
    })()

    seedMessages(session, 1)
    await drained
    expect(frames).toContainEqual(expect.objectContaining({ type: 'session/event', sessionId: session.id }))

    const history = await proxy.sessions.history(request({ sessionId: session.id }))
    if (!history.result.ok) throw new Error('history failed')
    expect('test/internal-count' in (history.result.value.projections?.values ?? {})).toBe(false)
    const listing = await proxy.sessions.list(request({}))
    if (!listing.result.ok) throw new Error('listing failed')
    const row = listing.result.value.items.find(item => item.sessionId === session.id)
    expect('test/internal-count' in (row?.projections?.values ?? {})).toBe(false)
    expect(frames.some(frame => frame.type === 'session/projection' && frame.key === 'test/internal-count')).toBe(false)
  })

  it('drops a disposed registration from subsequent tail pages (empty block, key absent)', async () => {
    const { ctx, session } = await harness(true)
    const dispose = ctx.sessionProjections.register(lastUserUnit())
    seedMessages(session, 1)
    const proxy = api(ctx)
    const before = await proxy.sessions.history(request({ sessionId: session.id }))
    if (!before.result.ok) throw new Error('unreachable')
    expect(before.result.value.projections?.values['test/last-user']).toEqual({ text: 'm0' })

    dispose()
    const after = await proxy.sessions.history(request({ sessionId: session.id }))
    if (!after.result.ok) throw new Error('unreachable')
    // The registry stays mounted; only the disposed key leaves while the
    // gateway-owned Session-list unit remains.
    expect(after.result.value.projections?.asOfSeq).toBe(session.seq - 1)
    expect('test/last-user' in (after.result.value.projections?.values ?? {})).toBe(false)
    expect(after.result.value.projections?.values.sessionListMetadata).toEqual({
      blank: false,
      visibleContentSeq: session.snapshotEvents().find(event => event.type === 'user/message')?.seq,
      lastPromptAt: session.snapshotEvents().at(-1)?.time,
    })
  })

  it('includes pending content in history but omits it from the Session list', async () => {
    const { ctx, session } = await harness(true)
    const message = createUserMessage({ content: [{ type: 'text', text: 'pending body' }], source: { kind: 'user' } })
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
    const gateway = api(ctx)
    const history = await gateway.sessions.history(request({ sessionId: session.id }))
    expect(history.result.ok).toBe(true)
    if (!history.result.ok) throw new Error('unexpected history refusal')
    expect(history.result.value.projections?.values.queuedInbox).toMatchObject([{ id: message.id, message }])
    const list = await gateway.sessions.list(request({}))
    expect(list.result.ok).toBe(true)
    if (!list.result.ok) throw new Error('unexpected list refusal')
    expect(list.result.value.items[0]?.projections?.values.queuedInbox).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('replays pending inbox without an Agent and removes the projection on gateway disposal', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(SessionProjectionRegistry)
    const session = ctx.sessions.create()
    const message = createUserMessage({ content: [{ type: 'text', text: 'pending after restart' }], source: { kind: 'user' } })
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
    const fiber = ctx.plugin(Object.assign((gatewayCtx: Context) => {
      createApiProxy(gatewayCtx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    }, { inject: ['sessions', 'agents', 'userQuestions', 'sessionProjections'] }))
    await fiber.await()
    await vi.waitFor(() => {
      expect(ctx.sessionProjections.snapshot(session).values.queuedInbox).toEqual([{ id: message.id, placement: 'queued', message }])
    })
    expect(ctx.agents.get(session.id)).toBeUndefined()
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    expect(ctx.sessionProjections.snapshot(session).values.queuedInbox).toEqual([])
    await fiber.dispose()
    expect(ctx.sessionProjections.snapshot(session).values.queuedInbox).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('removes the gateway-owned Session-list unit when the gateway fiber unloads', async () => {
    const { ctx, session } = await harness(true)
    expect('sessionListMetadata' in ctx.sessionProjections.snapshot(session).values).toBe(false)
    const fiber = ctx.plugin(Object.assign((gatewayCtx: Context) => {
      createApiProxy(gatewayCtx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    }, { inject: ['sessions', 'agents', 'userQuestions', 'sessionProjections'] }))
    await fiber.await()
    await vi.waitFor(() => {
      expect(ctx.sessionProjections.snapshot(session).values.sessionListMetadata)
        .toEqual({ blank: true, visibleContentSeq: null, lastPromptAt: null })
    })
    await fiber.dispose()
    expect('sessionListMetadata' in ctx.sessionProjections.snapshot(session).values).toBe(false)
  })
})

describe('session.list projections column', () => {
  it('serves attached rows from the live registry cut, watermarked for client seeding', async () => {
    const { ctx, session } = await harness(true)
    ctx.sessionProjections.register(lastUserUnit())
    const gateway = api(ctx)
    await new Promise(resolve => setTimeout(resolve, 0))
    session.append('turn/start', { turn: 1 })
    seedMessages(session, 1)
    const response = await gateway.sessions.list(request({}))
    if (!response.result.ok) throw new Error('unreachable')
    const row = response.result.value.items.find(item => item.sessionId === session.id)
    expect(row?.projections?.values['test/last-user']).toEqual({ text: 'm0' })
    expect(row?.projections?.values.sessionListMetadata).toEqual({
      blank: false,
      visibleContentSeq: 1,
      lastPromptAt: session.snapshotEvents().at(-1)?.time,
    })
    expect(row?.projections?.asOfSeq).toBe(session.seq - 1)
  })

  it('omits the column entirely when no registry is mounted', async () => {
    const { ctx, session } = await harness(false)
    seedMessages(session, 1)
    const response = await api(ctx).sessions.list(request({}))
    if (!response.result.ok) throw new Error('unreachable')
    const row = response.result.value.items.find(item => item.sessionId === session.id)
    expect(row).toBeDefined()
    expect(row !== undefined && 'projections' in row).toBe(false)
  })

  it('serves cold rows from the persisted projection cache with zero log loads', async () => {
    const { ctx } = await harness(true)
    const coldId = SessionId('session-cold-listing')
    const load = () => { throw new Error('list must not load event logs') }
    ctx.provide('sessionPersistence', {
      list: async () => [{ version: 0, id: coldId, createdAt: 5, cwd: '/tmp' }].map(header => ({ header })),
      listHeaders: async () => [{ version: 0, id: coldId, createdAt: 5, cwd: '/tmp' }],
      locate: () => undefined,
      load,
      inspect: load,
      readFrom: load,
    } as never)
    ctx.provide('sessionProjectionCache', {
      // The carrier hands the listed header through as the identity witness.
      cachedSnapshot: (meta: { id: unknown; createdAt: number }) =>
        (meta.id === coldId && meta.createdAt === 5
          ? { asOfSeq: 7, values: { 'test/last-user': { text: 'cached' } } }
          : undefined),
    } as never)
    const response = await api(ctx).sessions.list(request({}))
    if (!response.result.ok) throw new Error('unreachable')
    const row = response.result.value.items.find(item => item.sessionId === coldId)
    expect(row?.running).toBe(false)
    expect(row?.projections).toEqual({ asOfSeq: 7, values: { 'test/last-user': { text: 'cached' } } })
  })

  it('cold rows without a cache plugin (or without a stored row) just lack the column', async () => {
    const { ctx } = await harness(true)
    const coldId = SessionId('session-cold-uncached')
    ctx.provide('sessionPersistence', {
      list: async () => [{ version: 0, id: coldId, createdAt: 5, cwd: '/tmp' }].map(header => ({ header })),
      listHeaders: async () => [{ version: 0, id: coldId, createdAt: 5, cwd: '/tmp' }],
      locate: () => undefined,
    } as never)
    const response = await api(ctx).sessions.list(request({}))
    if (!response.result.ok) throw new Error('unreachable')
    const row = response.result.value.items.find(item => item.sessionId === coldId)
    expect(row).toBeDefined()
    expect(row !== undefined && 'projections' in row).toBe(false)
  })

  it('a throwing column read degrades that row, never the listing', async () => {
    const { ctx, session } = await harness(true)
    ctx.sessionProjections.register({
      ...lastUserUnit(),
      wire: {
        viewSchema: z.union([z.object({ text: z.string() }), z.null()]),
        view: () => { throw new Error('unit exploded') },
      },
    })
    seedMessages(session, 1)
    const response = await api(ctx).sessions.list(request({}))
    if (!response.result.ok) throw new Error('unreachable')
    const row = response.result.value.items.find(item => item.sessionId === session.id)
    expect(row).toBeDefined()
    expect(row !== undefined && 'projections' in row).toBe(false)
  })
})

describe('session/projection push frame', () => {
  async function nextFrame(stream: AsyncIterator<RpcRequest<MuxFrame>>): Promise<MuxFrame> {
    const result = await stream.next()
    if (result.done === true) throw new Error('mux ended before the expected frame')
    return result.value.payload
  }

  it('recalibrates a running subscription even if no event landed during disconnect', async () => {
    const { ctx, session } = await harness(true, 'running')
    ctx.sessionProjections.register(turnBoundaryProjectionDefinition)
    const proxy = api(ctx)
    session.append('turn/start', { turn: 1 })
    const now = vi.spyOn(Date, 'now')
    try {
      for (const time of [123_000, 153_000]) {
        now.mockReturnValue(time)
        const abort = new AbortController()
        try {
          const stream = proxy.events.mux(request({}), abort.signal)[Symbol.asyncIterator]()
          let frame = await nextFrame(stream)
          if (frame.type === 'session/event') frame = await nextFrame(stream)
          expect(muxFrameSchema.parse(frame)).toMatchObject({
            type: 'session/subscribed', sessionId: session.id, lastSeq: 0, serverNow: time,
          })
          expect(muxFrameSchema.safeParse({ ...frame, serverNow: -1 }).success).toBe(false)
        } finally {
          abort.abort()
        }
      }
    } finally {
      now.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  /** Read through the final durable event, including all its projection frames. */
  async function collect(iterable: AsyncIterable<RpcRequest<MuxFrame>>, lastSeq: number, abort: AbortController): Promise<MuxFrame[]> {
    const frames: MuxFrame[] = []
    for await (const envelope of iterable) {
      frames.push(envelope.payload)
      if (envelope.payload.type === 'session/event' && envelope.payload.event.seq === lastSeq) abort.abort()
    }
    return frames
  }

  it('broadcasts a frame per changed unit with the causing seq, and none for same-reference applies', async () => {
    const { ctx, session } = await harness(true)
    ctx.sessionProjections.register(lastUserUnit())
    const proxy = api(ctx)
    // The gateway's onChanged subscription lives in an inject child whose
    // fiber activates asynchronously; yield until it lands before appending.
    await new Promise(resolve => setTimeout(resolve, 0))
    const abort = new AbortController()
    const stream = proxy.events.mux({ rpcId: RpcId('t-proj-mux'), payload: {} }, abort.signal)
    const collected = collect(stream, 2, abort)

    const now = vi.spyOn(Date, 'now').mockReturnValue(100)
    seedMessages(session, 1)
    now.mockReturnValue(200)
    session.append('turn/start', { turn: 1 })
    now.mockReturnValue(300)
    seedMessages(session, 1)
    now.mockRestore()

    const frames = await collected
    const pushes = frames.filter(
      (f): f is Extract<MuxFrame, { type: 'session/projection' }> =>
        f.type === 'session/projection' && f.key === 'test/last-user',
    )
    expect(pushes).toEqual([
      { type: 'session/projection', sessionId: session.id, key: 'test/last-user', value: { text: 'm0' }, seq: 0 },
      { type: 'session/projection', sessionId: session.id, key: 'test/last-user', value: { text: 'm0' }, seq: 2 },
    ])
    expect(frames.filter(
      (f): f is Extract<MuxFrame, { type: 'session/projection' }> =>
        f.type === 'session/projection' && f.key === 'sessionListMetadata',
    )).toEqual([
      { type: 'session/projection', sessionId: session.id, key: 'sessionListMetadata', value: { blank: false, visibleContentSeq: 0, lastPromptAt: 100 }, seq: 0 },
      { type: 'session/projection', sessionId: session.id, key: 'sessionListMetadata', value: { blank: false, visibleContentSeq: 2, lastPromptAt: 300 }, seq: 2 },
    ])
    // Frame seq aligns with the tail block's asOfSeq vocabulary (higher-seq-wins compatible).
    const tail = await proxy.sessions.history(request({ sessionId: session.id }))
    if (!tail.result.ok) throw new Error('unreachable')
    expect(tail.result.value.projections?.asOfSeq).toBe(pushes.at(-1)?.seq)
  })

  it('streams every durable event when a system-message burst supersedes unread context breakdowns', async () => {
    const { ctx, session } = await harness(true)
    const other = ctx.sessions.create()
    const count = 550
    const seed = (target: Session): SessionSeq => target.append('system/message', {
      turn: 1, step: 1, message: createSystemMessage('previous system prompt'),
    }, { surfaceOp: 'append' }).seq
    const originalSeqs = Array.from({ length: count }, () => seed(session))
    const otherOriginal = seed(other)
    const tokens = z.object({ messageTokens: z.number(), systemTokens: z.number(), toolsTokens: z.number() })
    ctx.sessionProjections.register<'contextBreakdown', z.infer<typeof tokens> & { systems: never[] }>({
      key: 'contextBreakdown',
      stateSchema: tokens.extend({ systems: z.array(z.never()) }),
      init: () => ({ messageTokens: 0, systemTokens: 0, toolsTokens: 0, systems: [] }),
      apply: (state, event) => event.type === 'system/message' && event.data.message.content.length === 0
        ? { ...state, messageTokens: state.messageTokens + 1 }
        : state,
      wire: { viewSchema: tokens, view: ({ messageTokens, systemTokens, toolsTokens }) => ({ messageTokens, systemTokens, toolsTokens }) },
      stateVersion: 1,
    })
    const ready = Promise.withResolvers<undefined>()
    const onChanged = ctx.sessionProjections.onChanged.bind(ctx.sessionProjections)
    const spy = vi.spyOn(ctx.sessionProjections, 'onChanged').mockImplementationOnce((listener) => {
      const dispose = onChanged(listener)
      ready.resolve(undefined)
      return dispose
    })
    const proxy = api(ctx)
    await ready.promise
    spy.mockRestore()
    const abort = new AbortController()
    const stream = proxy.events.mux(request({}), abort.signal)[Symbol.asyncIterator]()
    try {
      for (const id of [session.id, other.id]) {
        expect(await nextFrame(stream)).toMatchObject({ type: 'session/event', sessionId: id, event: { seq: 0 } })
        expect(await nextFrame(stream)).toMatchObject({ type: 'session/subscribed', sessionId: id })
      }

      const replace = (target: Session, seq: SessionSeq): void => {
        target.append('system/message', { turn: 2, step: 1, message: createSystemMessage('') }, {
          surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
          sourceEventSeqs: [seq],
        })
      }
      for (const seq of originalSeqs) {
        if (seq === count - 1) replace(other, otherOriginal)
        replace(session, seq)
      }

      const frames: MuxFrame[] = []
      const initialViews = new Map([[session.id, [] as string[]], [other.id, [] as string[]]])
      while (true) {
        const payload = await nextFrame(stream)
        expect(payload.type).not.toBe('stream/error')
        if (payload.type === 'session/projection' && payload.key !== 'contextBreakdown') {
          expect(payload.seq).toBe(payload.sessionId === session.id ? count : 1)
          initialViews.get(payload.sessionId)?.push(payload.key)
          continue
        }
        frames.push(payload)
        if (payload.type === 'session/event' && payload.event.seq === 2 * count - 1) break
      }
      for (const keys of initialViews.values()) {
        expect(keys.sort()).toEqual(['inbox', 'modelSelection', 'queuedInbox', 'sessionListMetadata', 'userQuestions'])
      }
      expect(frames).toHaveLength(count + 3)
      expect(frames.flatMap(frame => frame.type === 'session/event' && frame.sessionId === session.id ? [frame.event.seq] : []))
        .toEqual(Array.from({ length: count }, (_, seq) => count + seq))
      expect(frames.slice(-4)).toMatchObject([
        { type: 'session/projection', sessionId: other.id, key: 'contextBreakdown', value: { messageTokens: 1, systemTokens: 0, toolsTokens: 0 }, seq: 1 },
        { type: 'session/event', sessionId: other.id, event: { seq: 1 } },
        { type: 'session/projection', sessionId: session.id, key: 'contextBreakdown', value: { messageTokens: count, systemTokens: 0, toolsTokens: 0 }, seq: 2 * count - 1 },
        { type: 'session/event', sessionId: session.id, event: { seq: 2 * count - 1 } },
      ])
    } finally {
      abort.abort()
      await stream.return?.()
    }
  })

  it('keeps a slow Fetch SSE reader bounded while durable events arrive across separate tasks', async () => {
    const { ctx, session } = await harness(false)
    const abort = new AbortController()
    const client = new InProcessApiClient(toFetchHandler(api(ctx)))
    const stream = client.events.mux({}, abort.signal)[Symbol.asyncIterator]()
    try {
      expect(await nextFrame(stream)).toMatchObject({ type: 'session/subscribed', sessionId: session.id })
      // One frame can fill the Fetch response's read-ahead slot while the reader is paused.
      seedMessages(session, 1)
      await new Promise<undefined>(resolve => setImmediate(resolve, undefined))
      for (let batch = 0; batch < 9; batch++) {
        seedMessages(session, 128)
        await new Promise<undefined>(resolve => setImmediate(resolve, undefined))
      }
      expect(await nextFrame(stream)).toMatchObject({ type: 'session/event', event: { seq: 0 } })
      expect(await nextFrame(stream)).toMatchObject({
        type: 'stream/error', error: { code: 'internal', message: 'event stream queue limit exceeded' },
      })
      expect((await stream.next()).done).toBe(true)
    } finally {
      abort.abort()
      await stream.return?.()
      await ctx.fiber.dispose()
    }
  })

  it('still closes a stalled mux when durable events alone exceed the item limit', async () => {
    const { ctx, session } = await harness(false)
    const abort = new AbortController()
    const stream = api(ctx).events.mux(request({}), abort.signal)[Symbol.asyncIterator]()
    try {
      expect(await nextFrame(stream)).toMatchObject({ type: 'session/subscribed', sessionId: session.id })
      seedMessages(session, 1025)
      expect(await nextFrame(stream)).toMatchObject({
        type: 'stream/error',
        error: { code: 'internal', message: 'event stream queue limit exceeded' },
      })
      expect((await stream.next()).done).toBe(true)
    } finally {
      abort.abort()
      await stream.return?.()
    }
  })

  it('emits no projection frames when the composition has no registry', async () => {
    const { ctx, session } = await harness(false)
    const proxy = api(ctx)
    const abort = new AbortController()
    const stream = proxy.events.mux({ rpcId: RpcId('t-noproj-mux'), payload: {} }, abort.signal)
    const frames: MuxFrame[] = []
    const drained = (async () => {
      for await (const envelope of stream) {
        frames.push(envelope.payload)
        if (frames.filter(f => f.type === 'session/event').length >= 2) abort.abort()
      }
    })()
    seedMessages(session, 2)
    await drained
    expect(frames.some(f => f.type === 'session/projection')).toBe(false)
  })

  it('coalesces wire-visible projection registration changes into host/projections-changed frames', async () => {
    const { ctx } = await harness(true)
    ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [], pinnedSessionIds: [], archiveRevision: 0 } as never)
    const proxy = api(ctx)
    const abort = new AbortController()
    const stream = proxy.events.host({ rpcId: RpcId('t-proj-host'), payload: {} }, abort.signal)[Symbol.asyncIterator]()
    try {
      const first = stream.next()
      // Two synchronous registrations coalesce into one host/projections-changed frame.
      const disposeA = ctx.sessionProjections.register(lastUserUnit())
      const disposeB = ctx.sessionProjections.register({
        key: 'test/second' as never,
        stateSchema: z.string(),
        init: () => 'v1',
        apply: (state: string) => state,
        wire: { viewSchema: z.string(), view: (state: string) => state },
        stateVersion: 1,
      } as never)
      const firstResult = await first
      expect(firstResult.done).toBe(false)
      if (!firstResult.done) expect(firstResult.value.payload).toEqual({ type: 'host/projections-changed' })

      // Releasing a unit also emits host/projections-changed; scoped registrations
      // (such as transient preset presenter mounts) do not trigger host broadcasts.
      const scoped = createScope(ctx, {})
      await scoped.ctx.inject(['sessionProjections'], (inner) => {
        inner.sessionProjections.register({
          key: 'test/scoped' as never,
          stateSchema: z.string(),
          init: () => 'v1',
          apply: (state: string) => state,
          wire: { viewSchema: z.string(), view: (state: string) => state },
          stateVersion: 1,
        } as never)
      })
      await scoped.dispose()
      await Promise.resolve()

      const second = stream.next()
      disposeA()
      const secondResult = await second
      expect(secondResult.done).toBe(false)
      if (!secondResult.done) expect(secondResult.value.payload).toEqual({ type: 'host/projections-changed' })
      disposeB()
      abort.abort()
      await stream.return?.()
      await Promise.resolve()
    } finally {
      abort.abort()
      await stream.return?.()
    }
  })
})
