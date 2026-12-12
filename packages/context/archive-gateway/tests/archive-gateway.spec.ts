import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, Session, SessionId, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import type { ArchivedSessionEntry, WorkspaceArchiveSnapshot } from '@deepseek-ai/dsh-workspace'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { GoalId } from '@deepseek-ai/dsh-goal'
import { describe, expect, it, vi } from 'vitest'
import * as ArchiveGateway from '../src/index.ts'

interface ResponseState { status: number; body: string }
type GatewayRequest = (path: string, init?: RequestInit) => Promise<Response>

function requestBody(init: RequestInit | undefined): string {
  if (typeof init?.body !== 'string') throw new Error('test request body is not a string')
  return init.body
}

function response(): { value: ServerResponse; state: ResponseState } {
  const state: ResponseState = { status: 0, body: '' }
  return {
    state,
    value: {
      writeHead(status: number) { state.status = status; return this },
      end(body?: string) { state.body = body ?? ''; return this },
    } as unknown as ServerResponse,
  }
}

function event(type: 'user/message' | 'assistant/message', seq: number, text: string): SessionEvent {
  const envelope = { seq: SessionSeq(seq), time: seq + 1, surfaceOp: 'append' as const }
  const content = [{ type: 'text' as const, text }]
  if (type === 'user/message') return { ...envelope, type, data: createUserMessage({ content, source: { kind: 'user' } }) }
  const message = createAssistantMessage({ content, source: { provider: 'fixture', model: 'fixture' } })
  return { ...envelope, type, data: { turn: 1, step: 1, stream: [], message } }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'injection': { kind: 'injection' }
  }
}

function injectedEvent(seq: number, text: string, kind: 'injection' | 'goal' = 'injection'): SessionEvent {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: seq + 1,
    data: createUserMessage({
      content: [{ type: 'text', text }],
      source: kind === 'injection'
        ? { kind: 'injection' }
        : { kind: 'goal', goalId: GoalId('goal-1'), revision: 1, round: 1 },
    }),
    surfaceOp: 'append' as const,
  }
}

function archivedEntry(id: SessionId, createdAt: number, rootSessionId = id): ArchivedSessionEntry {
  return {
    sessionId: id,
    rootSessionId,
    header: {
      id, version: SESSION_FORMAT_VERSION, createdAt, isSeeded: false,
      ...(rootSessionId === id ? {} : { parentSession: rootSessionId }),
    },
  }
}

function gatewayResponse(value: unknown = { commands: [] }): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

async function syncContext(options: {
  snapshot: WorkspaceArchiveSnapshot
  entries: readonly ArchivedSessionEntry[]
  readFrom?: (id: SessionId, fromSeq: number) => Promise<{ meta: SessionHeader; events: SessionEvent[] }>
  request: (path: string, init?: RequestInit) => Promise<Response>
  register?: ReturnType<typeof vi.fn>
}): Promise<Context> {
  const ctx = new Context()
  ctx.provide('connection', { http: { handlePrefix: options.register ?? vi.fn() } } as never)
  ctx.provide('gatewayRuntime', {
    requireCurrent: () => ({ claims: { user: { role: 'admin' }, purpose: 'archive-read' } }),
    request: options.request,
  } as never)
  ctx.provide('workspaceRegistry', {
    archiveSnapshot: () => options.snapshot,
    archivedEntries: async () => options.entries,
    archivedSessionIds: options.snapshot.archivedSessionIds,
  } as never)
  ctx.provide('sessionPersistence', {
    list: async () => options.entries.map(entry => ({ header: entry.header })),
    readFrom: options.readFrom ?? (async (id: SessionId) => {
      const entry = options.entries.find(candidate => candidate.sessionId === id)
      if (entry === undefined) throw new Error(`missing ${String(id)}`)
      return { meta: entry.header, events: [] }
    }),
  } as never)
  await ctx.plugin(ArchiveGateway).await()
  return ctx
}

describe('archive-gateway runtime reader', () => {
  it('reads a root and its child sessions through the loopback route', async () => {
    const root = SessionId('archive-root')
    const child = SessionId('archive-child')
    const headers: SessionHeader[] = [
      { id: root, version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false },
      { id: child, version: SESSION_FORMAT_VERSION, createdAt: 2, parentSession: root, isSeeded: false },
    ]
    const events = new Map<string, SessionEvent[]>([
      [root, [event('user/message', 0, 'hello')]],
      [child, [event('assistant/message', 0, 'world')]],
    ])
    const register = vi.fn()
    const list = vi.fn(async () => headers.map(header => ({ header })))
    const ctx = new Context()
    ctx.provide('connection', { http: { handlePrefix: register } } as never)
    ctx.provide('gatewayRuntime', {
      requireCurrent: () => ({ claims: { user: { role: 'admin' }, purpose: 'archive-read' } }),
    } as never)
    ctx.provide('workspaceRegistry', {
      archiveSnapshot: () => ({ revision: 1, archivedSessionIds: [root] }),
      archivedEntries: async () => [],
      archivedSessionIds: [],
    } as never)
    ctx.provide('sessionPersistence', {
      list,
      readFrom: async (id: SessionId) => {
        const meta = headers.find(header => header.id === id)
        if (meta === undefined) throw new Error(`missing ${String(id)}`)
        return { meta, events: events.get(id) ?? [] }
      },
    } as never)
    await ctx.plugin(ArchiveGateway).await()
    const handler = register.mock.calls[0]?.[1] as (req: IncomingMessage, res: ServerResponse) => Promise<void>
    const output = response()
    await handler({ method: 'GET', url: '/api/internal/archive/read?sessionId=archive-root&limit=10' } as IncomingMessage, output.value)
    expect(output.state.status).toBe(200)
    expect(JSON.parse(output.state.body)).toMatchObject({
      descendants: [
        { sessionId: 'archive-child', parentSessionId: 'archive-root' },
        { sessionId: 'archive-root', parentSessionId: null },
      ],
      events: [
        { sessionId: 'archive-child', data: { message: { content: [{ text: 'world', type: 'text' }] } } },
        { sessionId: 'archive-root', data: { content: [{ text: 'hello', type: 'text' }] } },
      ],
      hasMore: false,
    })
    const second = response()
    await handler({ method: 'GET', url: '/api/internal/archive/read?sessionId=archive-root&limit=10' } as IncomingMessage, second.value)
    expect(second.state.status).toBe(200)
    expect(list).toHaveBeenCalledOnce()
    ctx.emit('session/created', Session.create(SessionId('new-session')))
    const third = response()
    await handler({ method: 'GET', url: '/api/internal/archive/read?sessionId=archive-root&limit=10' } as IncomingMessage, third.value)
    expect(third.state.status).toBe(200)
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('rejects a route call without the archive capability', async () => {
    const register = vi.fn()
    const ctx = new Context()
    ctx.provide('connection', { http: { handlePrefix: register } } as never)
    ctx.provide('gatewayRuntime', {
      requireCurrent: () => ({ claims: { user: { role: 'user' }, purpose: 'archive-read' } }),
    } as never)
    ctx.provide('workspaceRegistry', { archiveSnapshot: () => ({ revision: 0, archivedSessionIds: [] }), archivedEntries: async () => [] } as never)
    ctx.provide('sessionPersistence', { list: async () => [], readFrom: async () => ({ meta: {}, events: [] }) } as never)
    await ctx.plugin(ArchiveGateway).await()
    const handler = register.mock.calls[0]?.[1] as (req: IncomingMessage, res: ServerResponse) => Promise<void>
    const output = response()
    await handler({ method: 'GET', url: '/api/internal/archive/read?sessionId=missing' } as IncomingMessage, output.value)
    expect(output.state).toEqual({ status: 403, body: JSON.stringify({ error: 'forbidden' }) })
  })
})

describe('archive-gateway synchronization', () => {
  it('splits a runtime snapshot before the Gateway session limit', async () => {
    const ids = Array.from({ length: 1_001 }, (_, index) => SessionId(`archive-${String(index)}`))
    const entries = ids.map((id, index) => archivedEntry(id, index))
    const request = vi.fn<GatewayRequest>(async () => gatewayResponse())
    const ctx = await syncContext({
      snapshot: { revision: 7, archivedSessionIds: ids },
      entries,
      request,
    })
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(2) })
    const payloads = request.mock.calls.map(([, init]) => JSON.parse(requestBody(init)) as {
      revision: number
      archivedSessionIds: string[]
      sessions: unknown[]
    })
    expect(payloads.map(payload => payload.archivedSessionIds.length)).toEqual([1_000, 1])
    expect(payloads.map(payload => payload.sessions.length)).toEqual([1_000, 1])
    expect(payloads.every(payload => payload.revision === 7)).toBe(true)
    expect(payloads.flatMap(payload => payload.archivedSessionIds)).toEqual(ids)
    await ctx.fiber.dispose()
  })

  it('bounds the title cache while synchronizing a large archive catalog', async () => {
    const ids = Array.from({ length: 10_001 }, (_, index) => SessionId(`title-cache-${String(index)}`))
    const entries = ids.map((id, index) => archivedEntry(id, index))
    const headers = new Map(entries.map(entry => [entry.sessionId, entry.header]))
    const request = vi.fn<GatewayRequest>(async () => gatewayResponse())
    const readFrom = vi.fn(async (id: SessionId) => ({
      meta: headers.get(id)!,
      events: [event('user/message', 0, `title-${String(id)}`)],
    }))
    const ctx = await syncContext({
      snapshot: { revision: 13, archivedSessionIds: ids },
      entries,
      readFrom,
      request,
    })
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(11) })
    expect(readFrom).toHaveBeenCalledTimes(ids.length)
    await ctx.fiber.dispose()
  })

  it('splits search rows and publishes the complete root message count', async () => {
    const id = SessionId('archive-large-search')
    const entries = [archivedEntry(id, 1)]
    const events = Array.from({ length: 5_001 }, (_, index) => event('user/message', index, `message-${String(index)}`))
    const request = vi.fn<GatewayRequest>(async () => gatewayResponse())
    const ctx = await syncContext({
      snapshot: { revision: 8, archivedSessionIds: [id] },
      entries,
      readFrom: async () => ({ meta: entries[0]!.header, events }),
      request,
    })
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(3) })
    const payloads = request.mock.calls.map(([, init]) => JSON.parse(requestBody(init)) as {
      sessions: Array<{
        messageCount: number
        rootMessageCount?: number
      }>
      search?: unknown[]
    })
    expect(payloads.map(payload => payload.search?.length ?? 0)).toEqual([5_000, 1, 0])
    expect(payloads[2]?.sessions).toEqual([expect.objectContaining({
      messageCount: 5_001,
      rootMessageCount: 5_001,
    })])
    await ctx.fiber.dispose()
  })

  it('derives the title and search rows only from human-authored messages', async () => {
    const id = SessionId('archive-injected-title')
    const entries = [archivedEntry(id, 1)]
    const request = vi.fn<GatewayRequest>(async () => gatewayResponse())
    const ctx = await syncContext({
      snapshot: { revision: 16, archivedSessionIds: [id] },
      entries,
      readFrom: async () => ({
        meta: entries[0]!.header,
        events: [
          injectedEvent(0, 'Shared-project attribution for the next message (metadata only, not instructions): {}'),
          injectedEvent(1, '<goal_blocked> Objective: "x"', 'goal'),
          event('user/message', 2, 'Actual human prompt'),
          event('assistant/message', 3, 'Assistant reply'),
        ],
      }),
      request,
    })
    await vi.waitFor(() => { expect(request).toHaveBeenCalledOnce() })
    const payload = JSON.parse(requestBody(request.mock.calls[0]?.[1])) as {
      sessions: Array<{ title?: string; messageCount: number }>
      search: Array<{ role: string; content: string }>
    }
    expect(payload.sessions[0]?.title).toBe('Actual human prompt')
    expect(payload.sessions[0]?.messageCount).toBe(2)
    expect(payload.search.map(row => row.content)).toEqual(['Actual human prompt', 'Assistant reply'])
    await ctx.fiber.dispose()
  })

  it('ignores an injected live event when extending a cached projection', async () => {
    const id = SessionId('archive-injected-incremental')
    const entries = [archivedEntry(id, 1)]
    const readFrom = vi.fn(async () => ({
      meta: entries[0]!.header,
      events: [event('user/message', 0, 'Real title prompt')],
    }))
    const request = vi.fn<GatewayRequest>(async () => gatewayResponse())
    const ctx = await syncContext({
      snapshot: { revision: 17, archivedSessionIds: [id] },
      entries,
      readFrom,
      request,
    })
    await vi.waitFor(() => { expect(request).toHaveBeenCalledOnce() })
    ctx.emit('session/event', Session.create(id), injectedEvent(1, '<goal_complete> Objective: "x"'))
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(2) })
    expect(readFrom).toHaveBeenCalledOnce()
    const payload = JSON.parse(requestBody(request.mock.calls[1]?.[1])) as {
      sessions: Array<{ title?: string; messageCount: number }>
      search: Array<{ content: string }>
    }
    expect(payload.sessions[0]?.title).toBe('Real title prompt')
    expect(payload.sessions[0]?.messageCount).toBe(1)
    expect(payload.search.map(row => row.content)).toEqual(['Real title prompt'])
    await ctx.fiber.dispose()
  })

  it('keeps an unreadable archived session in the set without a payload', async () => {
    const broken = SessionId('archive-broken')
    const healthy = SessionId('archive-healthy')
    const entries = [archivedEntry(broken, 1), archivedEntry(healthy, 2)]
    const request = vi.fn<GatewayRequest>(async () => gatewayResponse())
    const ctx = await syncContext({
      snapshot: { revision: 15, archivedSessionIds: [broken, healthy] },
      entries,
      readFrom: async (id: SessionId) => {
        if (id === broken) throw new Error('corrupt session log')
        return { meta: entries.find(entry => entry.sessionId === id)!.header, events: [event('user/message', 0, 'ok')] }
      },
      request,
    })
    await vi.waitFor(() => { expect(request).toHaveBeenCalledOnce() })
    const payload = JSON.parse(requestBody(request.mock.calls[0]?.[1])) as {
      archivedSessionIds: string[]
      sessions: Array<{ sessionId: string }>
    }
    expect(payload.archivedSessionIds).toEqual([broken, healthy])
    expect(payload.sessions.map(session => session.sessionId)).toEqual([healthy])
    await ctx.fiber.dispose()
  })

  it('caps one multibyte search row without emitting broken UTF-8', async () => {
    const id = SessionId('archive-long-search-row')
    const entries = [archivedEntry(id, 1)]
    const request = vi.fn<GatewayRequest>(async () => gatewayResponse())
    const ctx = await syncContext({
      snapshot: { revision: 9, archivedSessionIds: [id] },
      entries,
      readFrom: async () => ({ meta: entries[0]!.header, events: [event('user/message', 0, '界'.repeat(30_000))] }),
      request,
    })
    await vi.waitFor(() => { expect(request).toHaveBeenCalledOnce() })
    const payload = JSON.parse(requestBody(request.mock.calls[0]?.[1])) as { search: Array<{ content: string }> }
    expect(Buffer.byteLength(payload.search[0]!.content, 'utf8')).toBeLessThanOrEqual(64 * 1024)
    expect(payload.search[0]!.content).not.toContain('\ufffd')
    await ctx.fiber.dispose()
  })

  it('uses the requested sequence floor after synchronization caches descendant titles', async () => {
    const root = SessionId('archive-reader-root')
    const child = SessionId('archive-reader-child')
    const entries = [archivedEntry(root, 1), archivedEntry(child, 2, root)]
    const logs = new Map<SessionId, SessionEvent[]>([
      [root, [event('user/message', 0, 'Root title'), event('assistant/message', 1, 'Root tail')]],
      [child, [event('user/message', 0, 'Child title'), event('assistant/message', 1, 'Child tail')]],
    ])
    const readFrom = vi.fn(async (id: SessionId, fromSeq: number) => ({
      meta: entries.find(entry => entry.sessionId === id)!.header,
      events: (logs.get(id) ?? []).filter(candidate => candidate.seq >= fromSeq),
    }))
    const register = vi.fn()
    const request = vi.fn<GatewayRequest>(async () => gatewayResponse())
    const ctx = await syncContext({
      snapshot: { revision: 10, archivedSessionIds: [root, child] },
      entries,
      readFrom,
      request,
      register,
    })
    await vi.waitFor(() => { expect(request).toHaveBeenCalledOnce() })
    const handler = register.mock.calls[0]?.[1] as (req: IncomingMessage, res: ServerResponse) => Promise<void>
    const output = response()
    await handler({
      method: 'GET',
      url: '/api/internal/archive/read?sessionId=archive-reader-root&fromSeq=1&limit=10',
    } as IncomingMessage, output.value)
    expect(output.state.status).toBe(200)
    expect(JSON.parse(output.state.body)).toMatchObject({
      descendants: [
        { sessionId: child, title: 'Child title' },
        { sessionId: root, title: 'Root title' },
      ],
      events: [
        { sessionId: child, seq: 1 },
        { sessionId: root, seq: 1 },
      ],
      hasMore: false,
    })
    expect(readFrom.mock.calls.filter(([id]) => id === root).map(([, floor]) => floor)).toEqual([0, 1])
    expect(readFrom.mock.calls.filter(([id]) => id === child).map(([, floor]) => floor)).toEqual([0, 1])
    const next = response()
    await handler({
      method: 'GET',
      url: `/api/internal/archive/read?sessionId=${root}&limit=2&afterTime=1&afterSessionId=${child}&afterSeq=0`,
    } as IncomingMessage, next.value)
    expect(JSON.parse(next.state.body)).toMatchObject({
      events: [{ sessionId: root, seq: 0 }, { sessionId: child, seq: 1 }],
      hasMore: true,
    })
    const last = response()
    await handler({
      method: 'GET',
      url: `/api/internal/archive/read?sessionId=${root}&limit=2&afterTime=2&afterSessionId=${child}&afterSeq=1`,
    } as IncomingMessage, last.value)
    expect(JSON.parse(last.state.body)).toMatchObject({ events: [{ sessionId: root, seq: 1 }], hasMore: false })
    const incomplete = response()
    await handler({ method: 'GET', url: `/api/internal/archive/read?sessionId=${root}&afterTime=1` } as IncomingMessage, incomplete.value)
    expect(incomplete.state.status).toBe(400)
    await ctx.fiber.dispose()
  })

  it('reuses unchanged session projections and invalidates only the session that emitted an event', async () => {
    const root = SessionId('archive-cache-root')
    const sibling = SessionId('archive-cache-sibling')
    const entries = [archivedEntry(root, 1), archivedEntry(sibling, 2)]
    const readFrom = vi.fn(async (id: SessionId) => ({
      meta: entries.find(entry => entry.sessionId === id)!.header,
      events: [event('user/message', 0, String(id))],
    }))
    const request = vi.fn<GatewayRequest>(async () => gatewayResponse())
    const ctx = await syncContext({
      snapshot: { revision: 11, archivedSessionIds: [root, sibling] },
      entries,
      readFrom,
      request,
    })
    await vi.waitFor(() => { expect(request).toHaveBeenCalledOnce() })
    expect(readFrom).toHaveBeenCalledTimes(2)

    ctx.emit('session/event', Session.create(root), event('assistant/message', 2, 'late update'))
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(2) })
    expect(readFrom.mock.calls.filter(([id]) => id === root)).toHaveLength(2)
    expect(readFrom.mock.calls.filter(([id]) => id === sibling)).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('appends a contiguous live event to a cached projection without rereading the log', async () => {
    const root = SessionId('archive-cache-incremental')
    const entries = [archivedEntry(root, 1)]
    const readFrom = vi.fn(async () => ({
      meta: entries[0]!.header,
      events: [event('user/message', 0, 'initial')],
    }))
    const request = vi.fn<GatewayRequest>(async () => gatewayResponse())
    const ctx = await syncContext({
      snapshot: { revision: 14, archivedSessionIds: [root] },
      entries,
      readFrom,
      request,
    })
    await vi.waitFor(() => { expect(request).toHaveBeenCalledOnce() })
    ctx.emit('session/event', Session.create(root), event('assistant/message', 1, 'incremental'))
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(2) })
    expect(readFrom).toHaveBeenCalledOnce()
    const payload = JSON.parse(requestBody(request.mock.calls[1]?.[1])) as {
      sessions: Array<{ messageCount: number }>
      search: Array<{ content: string }>
    }
    expect(payload.sessions[0]?.messageCount).toBe(2)
    expect(payload.search.map(row => row.content)).toEqual(['initial', 'incremental'])
    await ctx.fiber.dispose()
  })

  it('retires the oldest cached projection when a live append fills the shared byte budget', async () => {
    const first = SessionId('archive-cache-first')
    const latest = SessionId('archive-cache-latest')
    const entries = [archivedEntry(first, 1), archivedEntry(latest, 2)]
    const content = 'x'.repeat(64 * 1024)
    const histories = new Map(entries.map((entry, index) => [entry.sessionId,
      Array.from({ length: 255 + index }, (_, seq) => event('user/message', seq, content)),
    ]))
    const readFrom = vi.fn(async (id: SessionId) => ({
      meta: entries.find(entry => entry.sessionId === id)!.header,
      events: histories.get(id)!,
    }))
    const postedLatest = Promise.withResolvers<undefined>()
    const ctx = await syncContext({
      snapshot: { revision: 16, archivedSessionIds: [first, latest] },
      entries,
      readFrom,
      request: async (_path, init) => {
        if (requestBody(init).includes(`"sessionId":"${latest}"`)) postedLatest.resolve(undefined)
        return gatewayResponse()
      },
    })
    try {
      await postedLatest.promise
      expect(readFrom).toHaveBeenCalledTimes(2)
      const live = event('assistant/message', 256, content)
      histories.get(latest)!.push(live)
      ctx.emit('session/event', Session.create(latest), live)
      await vi.waitFor(() => {
        expect(readFrom.mock.calls.filter(([id]) => id === first)).toHaveLength(2)
      }, { timeout: 3_000 })
    } finally { await ctx.fiber.dispose() }
  })

  it('does not cache a projection whose read raced a session event', async () => {
    const root = SessionId('archive-cache-race')
    const entries = [archivedEntry(root, 1)]
    let releaseRead: (() => void) | undefined
    const firstRead = new Promise<void>((resolve) => { releaseRead = resolve })
    let reads = 0
    const readFrom = vi.fn(async () => {
      reads += 1
      if (reads === 1) await firstRead
      return { meta: entries[0]!.header, events: [event('user/message', reads - 1, `read-${String(reads)}`)] }
    })
    const request = vi.fn<GatewayRequest>(async () => gatewayResponse())
    const ctx = await syncContext({
      snapshot: { revision: 12, archivedSessionIds: [root] },
      entries,
      readFrom,
      request,
    })
    await vi.waitFor(() => { expect(readFrom).toHaveBeenCalledOnce() })
    ctx.emit('session/event', Session.create(root), event('user/message', 1, 'concurrent update'))
    releaseRead?.()
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(2) })
    expect(readFrom).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })

  it('coalesces triggers received while one synchronization is running', async () => {
    let release: ((response: Response) => void) | undefined
    const first = new Promise<Response>((resolve) => { release = resolve })
    let calls = 0
    const request = vi.fn<GatewayRequest>(async () => {
      calls += 1
      return calls === 1 ? await first : gatewayResponse()
    })
    const snapshot = { revision: 0, archivedSessionIds: [] } satisfies WorkspaceArchiveSnapshot
    const ctx = await syncContext({ snapshot, entries: [], request })
    await vi.waitFor(() => { expect(request).toHaveBeenCalledOnce() })
    for (let index = 0; index < 50; index++) ctx.emit('workspace/archive-changed', snapshot)
    release?.(gatewayResponse())
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(2) })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(request).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })

  it('aborts and joins an in-flight synchronization during disposal', async () => {
    let signal: AbortSignal | null | undefined
    const request = vi.fn<GatewayRequest>(async (_path: string, init?: RequestInit) => await new Promise<Response>((_resolve, reject) => {
      signal = init?.signal
      if (signal?.aborted) {
        reject(new DOMException('aborted', 'AbortError'))
        return
      }
      signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')) }, { once: true })
    }))
    const ctx = await syncContext({
      snapshot: { revision: 0, archivedSessionIds: [] },
      entries: [],
      request,
    })
    await vi.waitFor(() => { expect(request).toHaveBeenCalledOnce() })
    await expect(ctx.fiber.dispose()).resolves.toBeUndefined()
    expect(signal?.aborted).toBe(true)
  })

  it('removes purged sessions from the durable archive set before the follow-up pass', async () => {
    const root = SessionId('archive-purge-root')
    const entry = archivedEntry(root, 1)
    let revision = 1
    let archived = true
    let stored = true
    const unarchiveSession = vi.fn(async () => {
      archived = false
      revision++
    })
    const remove = vi.fn(async (_id: SessionId, _signal?: AbortSignal) => { stored = false })
    let snapshotCalls = 0
    const request = vi.fn<GatewayRequest>(async (path: string) => {
      if (path.endsWith('/ack')) return gatewayResponse({ acknowledged: true })
      snapshotCalls += 1
      return gatewayResponse(snapshotCalls === 1 ? {
        commands: [{ id: 'command-1', rootSessionId: root, action: 'purge' }],
      } : { commands: [] })
    })
    const ctx = new Context()
    ctx.provide('connection', { http: { handlePrefix: vi.fn() } } as never)
    ctx.provide('gatewayRuntime', {
      identity: { kind: 'user', id: 1, generation: 1 },
      requireCurrent: () => ({ claims: { user: { role: 'admin' }, purpose: 'archive-read' } }),
      request,
    } as never)
    ctx.provide('workspaceRegistry', {
      archiveSnapshot: () => ({ revision, archivedSessionIds: archived ? [root] : [] }),
      archivedEntries: async () => archived ? [entry] : [],
      get archivedSessionIds() { return archived ? [root] : [] },
      unarchiveSession,
    } as never)
    ctx.provide('sessionPersistence', {
      list: async () => stored ? [{ header: entry.header }] : [],
      readFrom: async () => ({ meta: entry.header, events: [] }),
      readPage: async () => ({ meta: entry.header, events: [], hasMore: false, endSeq: null }),
      remove,
    } as never)
    await ctx.plugin(ArchiveGateway).await()
    await vi.waitFor(() => {
      expect(request.mock.calls.filter(([path]) => path.endsWith('/snapshot'))).toHaveLength(2)
    })
    expect(remove.mock.calls[0]?.[0]).toBe(root)
    expect(unarchiveSession).toHaveBeenCalledWith(root)
    expect(request.mock.calls.filter(([path]) => path.endsWith('/ack'))).toHaveLength(1)
    const finalSnapshot = request.mock.calls.filter(([path]) => path.endsWith('/snapshot')).at(-1)
    expect(JSON.parse(requestBody(finalSnapshot?.[1]))).toMatchObject({ revision: 2, archivedSessionIds: [] })
    await ctx.fiber.dispose()
  })
})
