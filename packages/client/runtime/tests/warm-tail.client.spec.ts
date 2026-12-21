import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { HistoryEntry, SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionRuntime } from '../src/client/sessions/service.ts'
import { createTestSessionRuntimePool } from './session-pool-fixture.client.ts'
import { MAX_WARM_TAIL_ENTRIES, MAX_WARM_TAIL_EVENTS, WarmTailCache, warmTailLastSeq } from '../src/client/sessions/warm-tail.ts'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { clientSessionKey } from '../src/client/index.ts'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { FakeApiClient, deferred, fakeRemote, ok } from './fake-api.client.ts'
import { ev } from './event-script.client.ts'

const sid = (id: string): SessionId => id as SessionId

function userEntry(seq: number, text: string): HistoryEntry {
  return {
    event: {
      type: 'user/message',
      seq: SessionSeq(seq),
      time: 1000 + seq,
      surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
    },
  }
}

function makeConnection(api: FakeApiClient): ConnectionHandle {
  return {
    api, isLoopback: true, interactions: 'none',
    metadataTiming: { requestTimeoutMs: 15_000, retryAfterMs: 10_000 },
    hostDescription: { getSnapshot: () => undefined, subscribe: () => () => {} },
    state: { getSnapshot: () => undefined, subscribe: () => () => {} },
    rpc: { call: () => Promise.reject(new Error('Unexpected generic RPC')) },
    reconnect: () => {},
    start: () => ({ stop: () => {} }),
    forTarget: () => makeConnection(api),
  }
}

describe('WarmTailCache', () => {
  it('enforces LRU capacity and ignores oversized snapshots', () => {
    const cache = new WarmTailCache(2)
    cache.set(sid('s1'), { entries: [userEntry(0, 'a')], hasMore: false, omittedSpans: [], historyDetail: 'conversation', tailSeq: 0, stale: false })
    cache.set(sid('s2'), { entries: [userEntry(0, 'b')], hasMore: false, omittedSpans: [], historyDetail: 'conversation', tailSeq: 0, stale: false })
    // Refresh s1 so s2 becomes the LRU candidate.
    cache.set(sid('s1'), { entries: [userEntry(0, 'a2')], hasMore: false, omittedSpans: [], historyDetail: 'conversation', tailSeq: 0, stale: false })
    cache.set(sid('s3'), { entries: [userEntry(0, 'c')], hasMore: false, omittedSpans: [], historyDetail: 'conversation', tailSeq: 0, stale: false })
    expect(cache.size).toBe(2)
    expect(cache.peek(sid('s2'))).toBeUndefined()
    expect(cache.peek(sid('s1'))).toBeDefined()
    expect(cache.peek(sid('s3'))).toBeDefined()

    const oversized = Array.from({ length: MAX_WARM_TAIL_EVENTS + 1 }, (_v, idx) => userEntry(idx, `m${idx}`))
    cache.set(sid('s1'), { entries: oversized, hasMore: false, omittedSpans: [], historyDetail: 'conversation', tailSeq: MAX_WARM_TAIL_EVENTS, stale: false })
    expect(cache.peek(sid('s1'))).toBeUndefined()
  })

  it('drops the cached index when the final marker cannot cover the new events', () => {
    const cache = new WarmTailCache()
    const id = sid('progress')
    const last = { turn: 1, startSeq: 0, endSeq: 1 }
    const progress = ev.stepStart(2, 1)
    for (const [items, event] of [
      [[], progress],
      [[{ ...last, endSeq: 0 }], progress],
      [[last], ev.stepStart(3, 1)],
      [[last], ev.stepStart(2, 2)],
      [[last], ev.turnStart(2, 2)],
      [[last], ev.assistant(2, 1, 'Answer')],
    ] as const) {
      cache.set(id, {
        entries: [{ event }], omittedSpans: [], hasMore: true, historyDetail: 'conversation', tailSeq: event.seq, stale: false,
        historyNavigation: { state: 'ready', items, asOfSeq: 1, totalTurns: 1, truncated: false, error: null },
      })
      expect(cache.take(id)?.historyNavigation).toBeUndefined()
    }
  })

  it('rereads a conversation page when an off-stage assistant retry can change its omitted spans', () => {
    const cache = new WarmTailCache()
    const id = sid('retry')
    const first = userEntry(0, 'start')
    const attempt: HistoryEntry['event'] = { type: 'assistant/attempt', seq: SessionSeq(1), time: 1001, data: { turn: 1, step: 0, stream: [] } }
    const page = { entries: [first], omittedSpans: [], hasMore: false, tailSeq: 0, stale: false }
    cache.set(id, { ...page, historyDetail: 'conversation' })
    cache.applyMuxEvent(id, attempt)
    expect(cache.peek(id)).toBeUndefined()
    cache.set(id, { ...page, historyDetail: 'full' })
    cache.applyMuxEvent(id, attempt)
    expect(cache.peek(id)?.entries[1]?.event).toEqual(attempt)
  })

  it('keeps the previous preview on completion off stage until the next turn starts', () => {
    const cache = new WarmTailCache()
    const id = sid('running')
    cache.set(id, {
      entries: [userEntry(1, 'running')], omittedSpans: [], historyDetail: 'conversation',
      hasMore: true, tailSeq: 1, stale: false, liveHistory: { pages: 0, bytes: 0, context: { turn: 1, startSeq: 0 } },
    })
    cache.applyMuxEvent(id, ev.turnEnd(2, 1))
    expect(cache.peek(id)?.stale).toBe(false)
    cache.applyMuxEvent(id, ev.turnStart(3, 2))
    expect(cache.peek(id)?.stale).toBe(true)
  })

  it('appends consecutive live mux events and marks stale on gaps or truncates on rewind', () => {
    const cache = new WarmTailCache()
    cache.set(sid('s1'), {
      entries: [userEntry(0, 'hello')],
      hasMore: false,
      omittedSpans: [],
      historyDetail: 'conversation',
      tailSeq: 0,
      stale: false,
    })
    // Duplicate seq is ignored.
    cache.applyMuxEvent(sid('s1'), userEntry(0, 'dup').event)
    expect(cache.peek(sid('s1'))?.entries).toHaveLength(1)
    expect(cache.peek(sid('s1'))?.stale).toBe(false)

    // Consecutive seq appends in place and stays fresh.
    cache.applyMuxEvent(sid('s1'), userEntry(1, 'next').event)
    expect(cache.peek(sid('s1'))?.entries).toHaveLength(2)
    expect(cache.peek(sid('s1'))?.tailSeq).toBe(1)
    expect(cache.peek(sid('s1'))?.stale).toBe(false)

    // Gap marks stale for background SWR catch-up.
    cache.applyMuxEvent(sid('s1'), userEntry(4, 'gap').event)
    expect(cache.peek(sid('s1'))?.stale).toBe(true)

    // Higher subscribed watermark marks stale; lower watermark evicts truncated log.
    cache.set(sid('s2'), { entries: [userEntry(2, 'two')], hasMore: false, omittedSpans: [], historyDetail: 'conversation', tailSeq: 2, stale: false })
    cache.onSubscribed(sid('s2'), 5)
    expect(cache.peek(sid('s2'))?.stale).toBe(true)
    cache.onSubscribed(sid('s2'), 1)
    expect(cache.peek(sid('s2'))).toBeUndefined()

    // warmTailLastSeq considers both entries and omitted spans.
    expect(warmTailLastSeq([], [])).toBeNull()
    expect(warmTailLastSeq([userEntry(2, 'x')], [{ startSeq: 3, endSeq: 7 }])).toBe(7)
  })
})

describe('SessionRuntime warm tail LRU, SWR, and prefetch', () => {
  async function createBench() {
    const ctx = new Context()
    const api = new FakeApiClient()
    const svc = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { persistSelection: false })
    return { ctx, api, svc }
  }

  it('reuses the index across contiguous tool progress but refreshes it for an answer', async () => {
    const { ctx, api, svc } = await createBench()
    const active = sid('running')
    const other = sid('other')
    const marker = { turn: 1, startSeq: 0, endSeq: 1, prompt: 'Question' }
    api.onList = async () => ok({
      items: [active, other].map(sessionId => ({ sessionId, updatedAt: 1, running: sessionId === active, blank: false })),
    })
    api.onHistory = async () => ok({
      events: [{ event: ev.turnStart(0, 1) }, userEntry(1, 'Question')], hasMore: false,
    })
    let reads = 0
    api.onHistoryIndex = async ({ sessionId }) => {
      if (sessionId === active) reads++
      const item = sessionId === active && reads > 1 ? { ...marker, endSeq: 5, response: 'Answer' } : marker
      return ok({ items: [item], asOfSeq: item.endSeq, totalTurns: 1, truncated: false })
    }
    const send = (event: HistoryEntry['event']) => {
      svc.handleMuxEnvelope({
        rpcId: 'live-tool' as never, payload: { type: 'session/event', sessionId: active, event } as never,
      })
    }
    const index = () => svc.binding(active)?.session.getSnapshot().historyNavigation
    try {
      await svc.refresh()
      svc.open(active)
      await vi.waitFor(() => { expect(index()?.state).toBe('ready') })
      send(ev.stepStart(2, 1))
      svc.open(other)
      await vi.waitFor(() => { expect(svc.binding(other)?.session.getSnapshot().openState).toBe('open') })
      send(ev.toolCall(3, 1, 'call', 'bash', '{}'))
      send(ev.toolResult(4, 1, 'call', 'output'))
      svc.open(active)
      await vi.waitFor(() => { expect(index()?.state).toBe('ready') })
      expect(reads).toBe(1)
      expect(index()).toMatchObject({ asOfSeq: 4, items: [{ ...marker, endSeq: 4 }] })
      expect(marker.endSeq).toBe(1)

      svc.open(other)
      send(ev.assistant(5, 1, 'Answer'))
      svc.open(active)
      await vi.waitFor(() => { expect(index()?.items.at(-1)?.response).toBe('Answer') })
      expect(reads).toBe(2)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reopens a recently visited session synchronously with 0 history and 0 subagent RPCs', async () => {
    const { ctx, api, svc } = await createBench()
    const historyBySession: Record<string, HistoryEntry[]> = {
      s1: [userEntry(0, 'from s1')],
      s2: [userEntry(0, 'from s2')],
    }
    api.onList = async () => ok({
      items: [
        { sessionId: sid('s1'), updatedAt: 2, running: false, blank: false },
        { sessionId: sid('s2'), updatedAt: 1, running: false, blank: false },
      ],
    })
    api.onHistory = async payload => ok({
      events: historyBySession[payload.sessionId] ?? [],
      hasMore: false,
    })
    try {
      await svc.refresh()
      svc.open(sid('s1'))
      await vi.waitFor(() => { expect(svc.binding(sid('s1'))?.session.getSnapshot().openState).toBe('open') })
      expect(api.callsOf('session.history')).toHaveLength(1)
      expect(api.callsOf('subagent.list')).toHaveLength(1)

      svc.open(sid('s2'))
      await vi.waitFor(() => { expect(svc.binding(sid('s2'))?.session.getSnapshot().openState).toBe('open') })
      expect(api.callsOf('session.history')).toHaveLength(2)
      expect(api.callsOf('subagent.list')).toHaveLength(2)

      // Live consecutive event arrives for off-stage s1 while viewing s2.
      svc.handleMuxEnvelope({
        rpcId: 'live-s1' as never,
        payload: { type: 'session/event', sessionId: sid('s1'), event: userEntry(1, 'live while away').event } as never,
      })

      // Returning to s1 paints synchronously with the updated tail and zero extra RPCs.
      svc.open(sid('s1'))
      const snap = svc.binding(sid('s1'))!.session.getSnapshot()
      expect(snap.openState).toBe('open')
      expect(svc.binding(sid('s1'))!.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0, 1])
      expect(api.callsOf('session.history')).toHaveLength(2)
      expect(api.callsOf('subagent.list')).toHaveLength(2)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('paints stale warm tail immediately and repairs gaps in the background after disconnect or gap', async () => {
    const { ctx, api, svc } = await createBench()
    let s1Events = [userEntry(0, 'initial')]
    api.onList = async () => ok({
      items: [
        { sessionId: sid('s1'), updatedAt: 2, running: false, blank: false },
        { sessionId: sid('s2'), updatedAt: 1, running: false, blank: false },
      ],
    })
    api.onHistory = async payload => ok({
      events: payload.sessionId === 's1' ? s1Events : [userEntry(0, 's2')],
      hasMore: false,
    })
    try {
      await svc.refresh()
      svc.open(sid('s1'))
      await vi.waitFor(() => { expect(svc.binding(sid('s1'))?.session.getSnapshot().openState).toBe('open') })
      svc.open(sid('s2'))
      await vi.waitFor(() => { expect(svc.binding(sid('s2'))?.session.getSnapshot().openState).toBe('open') })

      // Disconnect marks warm tails stale; host receives seq 1 before reconnect.
      svc.handleDisconnected()
      s1Events = [userEntry(0, 'initial'), userEntry(1, 'missed during disconnect')]
      svc.handleConnected()

      svc.open(sid('s1'))
      // Synchronous stale paint before repair completes.
      expect(svc.binding(sid('s1'))!.session.getSnapshot().openState).toBe('open')
      expect(svc.binding(sid('s1'))!.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0])

      // Background SWR repair catches up seq 1 seamlessly.
      await vi.waitFor(() => {
        expect(svc.binding(sid('s1'))!.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0, 1])
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('trims expanded older history back to the bounded tail on re-entry and enforces LRU eviction at 12', async () => {
    const { ctx, api, svc } = await createBench()
    const total = MAX_WARM_TAIL_ENTRIES + 2
    const ids = Array.from({ length: total }, (_v, idx) => sid(`s${idx}`))
    api.onList = async () => ok({
      items: ids.map((sessionId, idx) => ({ sessionId, updatedAt: idx + 1, running: false, blank: false })),
    })
    api.onHistory = async (payload) => {
      if (payload.sessionId === 's0' && payload.beforeSeq === 10) {
        return ok({ events: [userEntry(8, 'old-8'), userEntry(9, 'old-9')], hasMore: false })
      }
      if (payload.sessionId === 's0') {
        return ok({ events: [userEntry(10, 'tail-10')], hasMore: true })
      }
      return ok({ events: [userEntry(0, payload.sessionId)], hasMore: false })
    }
    try {
      await svc.refresh()
      svc.open(ids[0]!)
      await vi.waitFor(() => { expect(svc.binding(ids[0]!)?.session.getSnapshot().openState).toBe('open') })
      // Expand older history on s0, then switch to s1 and back to s0.
      await svc.binding(ids[0]!)!.session.loadOlder()
      expect(svc.binding(ids[0]!)!.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([8, 9, 10])
      svc.open(ids[1]!)
      await vi.waitFor(() => { expect(svc.binding(ids[1]!)?.session.getSnapshot().openState).toBe('open') })
      // Returning to s0 restores the bounded tail ([10] with hasMore=true) without an extra history RPC.
      const beforeReturn = api.callsOf('session.history').length
      svc.open(ids[0]!)
      expect(svc.binding(ids[0]!)!.session.getSnapshot().openState).toBe('open')
      expect(svc.binding(ids[0]!)!.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([10])
      expect(svc.binding(ids[0]!)!.eventSource.getSnapshot().hasMore).toBe(true)
      expect(api.callsOf('session.history')).toHaveLength(beforeReturn)

      // Visit more than MAX_WARM_TAIL_ENTRIES other sessions so s0 is evicted from the LRU.
      for (let i = 1; i < total; i++) {
        svc.open(ids[i]!)
        await vi.waitFor(() => { expect(svc.binding(ids[i]!)?.session.getSnapshot().openState).toBe('open') })
      }
      const callsBefore = api.callsOf('session.history').length
      svc.open(ids[0]!)
      await vi.waitFor(() => { expect(api.callsOf('session.history').length).toBe(callsBefore + 1) })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves the live preview and recent tools on a warm switch without repeating three large reads', async () => {
    const { ctx, api, svc } = await createBench()
    const main = sid('running')
    const other = sid('idle')
    api.onList = async () => ok({
      items: [
        { sessionId: main, updatedAt: 2, running: true, blank: false },
        { sessionId: other, updatedAt: 1, running: false, blank: false },
      ],
    })
    const historyContext = { turn: 1, startSeq: 0, prompt: { seq: 1, text: 'review' } }
    api.onHistory = async ({ sessionId, beforeSeq }) => {
      if (sessionId === other) return ok({ events: [userEntry(0, 'idle')], hasMore: false })
      const seq = (beforeSeq ?? 12) - 1
      const projections = { asOfSeq: seq, historyContext, values: { turnBoundary: {
        turn: 1, startSeq: 0, startedAt: 1000, totalMs: 0,
      } } }
      return {
        ...ok({
          events: [{ event: ev.toolResult(seq, 1, `call-${seq}`, 'output', seq) }], hasMore: true,
          ...(beforeSeq === undefined ? { projections } : {}),
        }),
        responseBytes: 181389,
      }
    }
    try {
      await svc.refresh()
      svc.prefetch(main)
      svc.open(main)
      const snapshot = () => svc.binding(main)!.session.getSnapshot()
      await vi.waitFor(() => { expect(snapshot().historyStartSeq).toBe(8) })
      expect(snapshot().historyContext).toEqual(historyContext)
      expect(api.callsOf('session.history')).toHaveLength(4)

      svc.open(other)
      await vi.waitFor(() => { expect(svc.binding(other)?.session.getSnapshot().openState).toBe('open') })
      const calls = api.callsOf('session.history').length
      svc.open(main)
      expect(snapshot()).toMatchObject({ historyContext, historyStartSeq: 8, loadingOlder: false, historyWindowMode: 'tail' })
      expect(svc.binding(main)!.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([8, 9, 10, 11])
      expect(api.callsOf('session.history')).toHaveLength(calls)
      svc.open(other)
      await vi.waitFor(() => { expect(svc.binding(other)?.session.getSnapshot().openState).toBe('open') })
      svc.handleMuxEnvelope({
        rpcId: 'live-thinking' as never,
        payload: { type: 'session/assistant-stream', sessionId: main, frame: {
          type: 'start', attemptId: 'next-attempt' as never, revision: 1, startedAfterSeq: 11, turn: 1, step: 12,
        } },
      })
      const beforeReopen = api.callsOf('session.history').length
      svc.prefetch(main)
      svc.open(main)
      await vi.waitFor(() => { expect(snapshot().historyContext).toEqual(historyContext) })
      expect(snapshot().historyStartSeq).toBe(8)
      expect(api.callsOf('session.history')).toHaveLength(beforeReopen + 1)
      svc.handleMuxEnvelope({
        rpcId: 'live-end' as never, payload: { type: 'session/event', sessionId: main, event: ev.turnEnd(12, 1) },
      })
      expect(snapshot().historyContext).toEqual(historyContext)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps the original receive time when a prefetched turn opens later', async () => {
    const { ctx, api, svc } = await createBench()
    const sessionId = sid('prefetch-clock')
    api.onList = async () => ok({
      items: [{ sessionId, updatedAt: 2, running: true, blank: false }],
    })
    api.onHistory = async () => ok({
      events: [userEntry(0, 'clock')], hasMore: false,
      projections: { asOfSeq: 0, serverNow: 55_000, values: {} },
    })
    const mono = vi.spyOn(performance, 'now').mockReturnValue(5_000)
    try {
      await svc.refresh()
      svc.prefetch(sessionId)
      await Promise.resolve()
      await Promise.resolve()
      mono.mockReturnValue(9_000)
      svc.open(sessionId)
      const snapshot = svc.binding(sessionId)?.session.getSnapshot()
      expect(snapshot?.openState).toBe('open')
      expect(snapshot?.hostClock).toMatchObject({ serverNow: 55_000, monotonicNow: 5_000 })
      expect(api.callsOf('session.history')).toHaveLength(1)
    } finally {
      mono.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('deduplicates in-flight hover/pointerdown prefetch with explicit open and caps concurrency at 2', async () => {
    const { ctx, api, svc } = await createBench()
    const gates = new Map<string, ReturnType<typeof deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>>>()
    api.onList = async () => ok({
      items: [
        { sessionId: sid('s1'), updatedAt: 4, running: false, blank: false },
        { sessionId: sid('s2'), updatedAt: 3, running: false, blank: false },
        { sessionId: sid('s3'), updatedAt: 2, running: false, blank: false },
        { sessionId: sid('blank'), updatedAt: 1, running: false, blank: true },
      ],
    })
    api.onHistory = (payload) => {
      const gate = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
      gates.set(payload.sessionId, gate)
      return gate.promise
    }
    try {
      await svc.refresh()
      // Blank sessions are never speculatively prefetched.
      svc.prefetch(sid('blank'))
      expect(api.callsOf('session.history')).toHaveLength(0)

      // Concurrency bound: 3 rapid prefetches start only 2 RPCs.
      svc.prefetch(sid('s1'))
      svc.prefetch(sid('s2'))
      svc.prefetch(sid('s3'))
      expect(api.callsOf('session.history').map(c => (c as { sessionId: string }).sessionId)).toEqual(['s1', 's2'])

      // Explicit open while s1 prefetch is in-flight joins the exact same promise (0 duplicate RPC).
      svc.open(sid('s1'))
      expect(api.callsOf('session.history').map(c => (c as { sessionId: string }).sessionId)).toEqual(['s1', 's2'])
      gates.get('s1')!.resolve(ok({ events: [userEntry(0, 'prefetched s1')], hasMore: false }))
      await vi.waitFor(() => { expect(svc.binding(sid('s1'))?.session.getSnapshot().openState).toBe('open') })
      expect(svc.binding(sid('s1'))!.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0])

      // Settled prefetch for s2 populates warm cache -> opening s2 paints synchronously with 0 new RPC.
      gates.get('s2')!.resolve(ok({ events: [userEntry(0, 'prefetched s2')], hasMore: false }))
      await gates.get('s2')!.promise
      await Promise.resolve()
      svc.open(sid('s2'))
      expect(svc.binding(sid('s2'))!.session.getSnapshot().openState).toBe('open')
      expect(api.callsOf('session.history').map(c => (c as { sessionId: string }).sessionId)).toEqual(['s1', 's2'])
    } finally {
      for (const gate of gates.values()) gate.resolve(ok({ events: [], hasMore: false }))
      await ctx.fiber.dispose()
    }
  })

  it('clears warm tails on account invalidation in SessionRuntimePool and delegates prefetch', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    api.onList = async () => ok({
      items: [
        { sessionId: sid('s1'), updatedAt: 2, running: false, blank: false },
        { sessionId: sid('s2'), updatedAt: 1, running: false, blank: false },
      ],
    })
    api.onHistory = async payload => ok({ events: [userEntry(0, payload.sessionId)], hasMore: false })
    const base = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { provideService: false, persistSelection: false })
    const pool = createTestSessionRuntimePool(ctx, base, makeConnection(api), fakeRemote(api))
    try {
      await pool.refresh()
      const k1 = clientSessionKey({ kind: 'personal' }, sid('s1'))
      const k2 = clientSessionKey({ kind: 'personal' }, sid('s2'))
      pool.prefetch(k2)
      await vi.waitFor(() => { expect(api.callsOf('session.history')).toHaveLength(1) })
      // Allow the settled prefetch microtask to populate the warm tail cache.
      await Promise.resolve()
      await Promise.resolve()
      pool.open(k2)
      expect(pool.binding(k2)?.session.getSnapshot().openState).toBe('open')
      expect(api.callsOf('session.history')).toHaveLength(1)

      pool.invalidateAccount()
      // Subsequent prefetch after account invalidation is ignored.
      pool.prefetch(k1)
      expect(api.callsOf('session.history')).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
