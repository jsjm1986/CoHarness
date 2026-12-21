import { describe, expect, it, vi } from 'vitest'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { ApiProxy, HostFrame, MuxFrame } from '../src/api/index.ts'
import type { ResponseValue } from '../src/api/rpc-map.ts'
import type { ClientResponse, RpcMessage, RpcReceipt, RpcRequest } from '../src/api/rpc.ts'
import { RpcId } from '../src/api/rpc.ts'
import { toFetchHandler } from '../src/fetch/handler.ts'
import { AbstractApiClient, ApiTransportError, ApiResponseTooLargeError, InProcessApiClient, readApiResponseBytes, readApiResponseText } from '../src/fetch/client.ts'

const SCRIPTED_HISTORY_PAGE = {
  events: [
    {
      event: {
        type: 'assistant/attempt',
        seq: SessionSeq(1),
        time: 1000,
        data: { turn: 1, step: 1, stream: [{ type: 'chunk', time: 1000, chunk: { type: 'text-delta', index: 0, text: 'packed ' } }] },
      },
    },
    {
      event: {
        type: 'assistant/attempt',
        seq: SessionSeq(2),
        time: 1010,
        data: { turn: 1, step: 1, stream: [{ type: 'chunk', time: 1010, chunk: { type: 'text-delta', index: 0, text: 'history ' } }] },
      },
    },
    {
      event: {
        type: 'assistant/attempt',
        seq: SessionSeq(3),
        time: 1020,
        data: { turn: 1, step: 1, stream: [{ type: 'chunk', time: 1020, chunk: { type: 'text-delta', index: 0, text: 'page' } }] },
      },
    },
    {
      event: {
        type: 'tool/call',
        seq: SessionSeq(4),
        time: 1030,
        data: { turn: 1, step: 1, callId: 'call-1' as never, name: 'bash', arguments: '{"command":"pwd"}' },
      },
      view: { for: 'call', view: { card: 'terminal', title: 'pwd' } },
    },
  ],
  hasMore: false,
  projections: {
    asOfSeq: 4,
    values: { todos: [{ content: 'preserve projection', status: 'in_progress' }] },
  },
} satisfies ResponseValue<'session.history'>

/** Minimal in-memory ApiProxy: echoes rpcIds, scripts one frame per stream. */
function fakeApi(overrides: Partial<{ muxFrames: MuxFrame[]; hostFrames: HostFrame[]; crashOn: string }> = {}): ApiProxy {
  const muxFrames = overrides.muxFrames ?? [{ type: 'session/subscribed', sessionId: 's1' as never, lastSeq: -1 }]
  const hostFrames = overrides.hostFrames ?? [{ type: 'host/session-removed', sessionId: 's1' as never }]
  async function * stream<F>(frames: F[], signal: AbortSignal): AsyncGenerator<RpcRequest<F>> {
    for (const payload of frames) {
      if (signal.aborted) return
      yield { rpcId: RpcId(`frame-${String(frames.indexOf(payload))}`), payload }
    }
  }
  return {
    hasLiveClient: () => true,
    desktop: {
      status: async request => ({ rpcId: request.rpcId, result: { ok: true, value: null } }),
      confirm: async request => ({ rpcId: request.rpcId, result: { ok: false, error: { code: 'internal', message: 'No desktop configured.', details: {} } } }),
    },
    sessions: {
      async list(request) {
        if (overrides.crashOn === 'session.list') throw new Error('impl crashed')
        return { rpcId: request.rpcId, result: { ok: true, value: { items: [] } } }
      },
      async search(request) {
        return {
          rpcId: request.rpcId,
          result: {
            ok: true,
            value: { items: [{ sessionId: 's1' as never, snippet: 'fixture match' }], hasMore: false },
          },
        }
      },
      async create(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { sessionId: 's-new' as never } } }
      },
      async history(request) {
        if (request.payload.sessionId === ('scripted-history' as never)) {
          return {
            rpcId: request.rpcId,
            result: { ok: true, value: SCRIPTED_HISTORY_PAGE },
          }
        }
        if (request.payload.sessionId === ('with-projections' as never)) {
          return {
            rpcId: request.rpcId,
            result: { ok: true, value: { events: [], hasMore: false, projections: { asOfSeq: 9, values: { todos: [{ content: 'current', status: 'in_progress' as const }] } } } },
          }
        }
        return {
          rpcId: request.rpcId,
          result: { ok: false, error: { code: 'session-not-found', message: 'nope', details: { sessionId: request.payload.sessionId } } },
        }
      },
      async historyIndex(request) {
        return {
          rpcId: request.rpcId,
          result: { ok: true, value: { asOfSeq: 0, totalTurns: 0, items: [], truncated: false } },
        }
      },
      async models(request) {
        return {
          rpcId: request.rpcId,
          result: {
            ok: true,
            value: {
              current: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
              routable: true,
              groups: [],
              failures: [],
            },
          },
        }
      },
      async selectModel(request) {
        return {
          rpcId: request.rpcId,
          result: {
            ok: true,
            value: {
              selected: {
                provider: request.payload.provider,
                model: request.payload.model,
                ...request.payload.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: request.payload.reasoningEffort },
              },
            },
          },
        }
      },
      async rename(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { title: request.payload.title, seq: 0 } } }
      },
      async fork(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { sessionId: 's-fork' as never } } }
      },
      async prompt(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { accepted: true as const } } }
      },
      async promptStatus(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { state: 'unknown' as const } } }
      },
      async attachment(request) {
        return {
          rpcId: request.rpcId,
          result: { ok: true, value: { attachment: { attachmentId: 'a' as never, mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1 }, data: 'AA==' } },
        }
      },
      async updateQueue(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { accepted: true as const } } }
      },
      async cancel(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { accepted: true as const } } }
      },
      async activate(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { accepted: true as const } } }
      },
    },
    subagents: {
      async history(request) {
        if (request.payload.childSessionId === ('scripted-history' as never)) {
          return { rpcId: request.rpcId, result: { ok: true, value: SCRIPTED_HISTORY_PAGE } }
        }
        return { rpcId: request.rpcId, result: { ok: true, value: { events: [], hasMore: false } } }
      },
    },
    jobs: {
      async output(request) {
        return { rpcId: request.rpcId, result: { ok: false, error: { code: 'internal' as const, message: 'stub', details: {} } } }
      },
      async kill(request) {
        return { rpcId: request.rpcId, result: { ok: false, error: { code: 'internal' as const, message: 'stub', details: {} } } }
      },
    },
    host: {
      async describe(request) {
        return {
          rpcId: request.rpcId,
          result: {
            ok: true,
            value: { version: 'v', cwd: '/w', attachedSessions: 0, home: '/h', canOpenPath: true, fileManager: 'directory' as const },
          },
        }
      },
      async pickDirectory(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { path: null } } }
      },
      async listDirectory(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { path: '/w', home: '/w', crumbs: [{ name: '/', path: '/', hidden: false }], entries: [], truncated: false } } }
      },
      async createDirectory(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { path: '/w/new' } } }
      },
      async openPath(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { opened: true as const } } }
      },
      async fileApplications(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { applications: [{ id: 'app.one', name: 'One', default: true, icon: null }] } } }
      },
    },
    workspace: {
      async list(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } } }
      },
      async create(request) {
        return {
          rpcId: request.rpcId,
          result: { ok: true, value: { workspace: { workspaceId: 'w1' as never, path: '/w', title: 'w', sessionIds: [], createdAt: 't', updatedAt: 't' }, created: true } },
        }
      },
      async rename(request) {
        return {
          rpcId: request.rpcId,
          result: { ok: true, value: { workspace: { workspaceId: 'w1' as never, path: '/w', title: 'w', sessionIds: [], createdAt: 't', updatedAt: 't' } } },
        }
      },
      async delete(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { deleted: true as const } } }
      },
      async insertBefore(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { workspaceIds: [request.payload.workspaceId] } } }
      },
      async insertSessionBefore(request) {
        return {
          rpcId: request.rpcId,
          result: { ok: true, value: { workspace: { workspaceId: 'w1' as never, path: '/w', title: 'w', sessionIds: [], createdAt: 't', updatedAt: 't' } } },
        }
      },
      async archiveSession(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { archivedSessionIds: [request.payload.sessionId] } } }
      },
      async unarchiveSession(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { archivedSessionIds: [] } } }
      },
      async pinSession(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { pinnedSessionIds: [request.payload.sessionId] } } }
      },
      async unpinSession(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { pinnedSessionIds: [] } } }
      },
    },
    workspaceChanges: {
      async summary(request) { return { rpcId: request.rpcId, result: { ok: true, value: null } } },
      async diff(request) { return { rpcId: request.rpcId, result: { ok: true, value: null } } },
    },
    workspaceFiles: {
      async renderOffice(request) { return { rpcId: request.rpcId, result: { ok: false, error: {
        code: 'document-error', message: 'Office conversion is unavailable in this fixture.', details: { reason: 'unavailable' },
      } } } },
      async list(request) { return { rpcId: request.rpcId, result: { ok: true, value: { path: '', entries: [], truncated: false } } } },
      async stat(request) { return { rpcId: request.rpcId, result: { ok: true, value: { path: request.payload.path, type: 'file', bytes: 0, version: 'v' } } } },
      async read(request) { return { rpcId: request.rpcId, result: { ok: true, value: { path: request.payload.path, offset: request.payload.offset ?? 1, limit: request.payload.limit ?? 1, text: '', eof: true, version: 'v' } } } },
      async readBytes(request) { return { rpcId: request.rpcId, result: { ok: true, value: { path: request.payload.path, offset: request.payload.offset ?? 0, bytes: '', eof: true, version: 'v' } } } },
    },
    agentPresets: {
      openDocument(request: RpcRequest<{ agentPreset: string }>) {
        return Promise.resolve({ rpcId: request.rpcId, result: { ok: true as const, value: { opened: true as const } } })
      },
    },
    skills: {
      async list(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { skills: [{ name: 'commit-helper', description: 'Git commits', modelInvocable: true }] } } }
      },
      async get(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: request.payload.name === 'commit-helper' ? { skill: {
          name: 'commit-helper', description: 'Git commits', contentMarkdown: '# Commits\n\nReview the diff.\n',
        } } : {} } }
      },
    },
    settings: {
      async describe(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { writable: true, hasDocument: false, namespaces: [] } } }
      },
      async openDocument(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { opened: true as const } } }
      },
      async update(request) {
        return { rpcId: request.rpcId, result: { ok: false, error: { code: 'settings-rejected', message: 'stub', details: { ns: request.payload.ns } } } }
      },
      async replace(request) {
        return { rpcId: request.rpcId, result: { ok: false, error: { code: 'settings-rejected', message: 'stub', details: { ns: request.payload.ns } } } }
      },
      async mutate(request) {
        return { rpcId: request.rpcId, result: { ok: false, error: { code: 'settings-rejected', message: 'stub', details: { ns: request.payload.ns } } } }
      },
    },
    credentials: {
      async describe(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { credentials: {} } } }
      },
      async set(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: {} } }
      },
      async unset(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: {} } }
      },
    },
    llm: {
      async providers(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { providers: [] } } }
      },
      async models(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { groups: [], failures: [] } } }
      },
      async discoverModels(request) {
        return { rpcId: request.rpcId, result: { ok: true, value: { models: [] } } }
      },
    },
    events: {
      mux: (_request, signal) => stream(muxFrames, signal),
      host: (_request, signal) => stream(hostFrames, signal),
    },
    async respond(message: ClientResponse): Promise<RpcReceipt> {
      return message.rpcId === 'known' ? { accepted: true } : { accepted: false, reason: 'not-pending' }
    },
    downloads: {
      async sessionLog() {
        return new Response('stub', { status: 404 })
      },
    },
  }
}

function client(api: ApiProxy = fakeApi(), timeoutMs?: number): InProcessApiClient {
  return new InProcessApiClient(toFetchHandler(api), timeoutMs)
}

async function collect<F>(stream: AsyncIterable<RpcRequest<F>>): Promise<RpcRequest<F>[]> {
  const out: RpcRequest<F>[] = []
  for await (const envelope of stream) out.push(envelope)
  return out
}

/** A local stream whose cancellation acknowledgement is held until after the caller settles. */
function delayedCleanup(text: string) {
  const release = Promise.withResolvers<undefined>()
  const cancel = vi.fn(() => release.promise)
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(text)) },
    cancel,
  })
  async function beforeCleanup<T>(operation: Promise<T>): Promise<T> {
    // All bytes are already buffered. The next task leaves the stream and its consumer a full microtask drain.
    const blocked = new Promise<never>((_resolve, reject) => {
      setImmediate(() => { reject(new Error('caller is waiting for cancellation acknowledgement')) })
    })
    try { return await Promise.race([operation, blocked]) } finally { release.resolve(undefined) }
  }
  return { body, cancel, beforeCleanup }
}

describe('fetch completion with delayed stream cleanup', () => {
  it.each([true, false])('returns the unary byte limit error before cleanup with declared length %s', async (declared) => {
    const { body, cancel, beforeCleanup } = delayedCleanup('12345')
    const client = new InProcessApiClient({
      fetch: async () => new Response(body, declared ? { headers: { 'content-length': '5' } } : undefined),
    }, undefined, 4)
    await expect(beforeCleanup(client.sessions.list({}))).rejects.toBeInstanceOf(ApiResponseTooLargeError)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it.each(['declared', 'streamed', 'disconnected'])('returns a final status for a %s upload before cleanup', async (kind) => {
    const { body, cancel, beforeCleanup } = delayedCleanup('{"rpcId":')
    const handler = toFetchHandler(fakeApi(), { requestBodyMaxBytes: kind === 'disconnected' ? 64 : 4 })
    const headers = new Headers({ 'content-type': 'application/json' })
    if (kind === 'declared') headers.set('content-length', '9')
    const init = { method: 'POST', body, headers, duplex: 'half', ...kind === 'disconnected' ? { signal: AbortSignal.abort() } : {} }
    const response = await beforeCleanup(handler.fetch(new Request('http://host/api/session.list', init)))
    expect(response.status).toBe(kind === 'disconnected' ? 499 : 413)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it.each(['return', 'abort'])('closes the SSE iterator on %s before the transport acknowledges cancellation', async (exit) => {
    const frame = { type: 'server-request', rpcId: 'f0', method: 'session/subscribed', payload: { type: 'session/subscribed', sessionId: 's', lastSeq: -1 } }
    const { body, cancel, beforeCleanup } = delayedCleanup('data: ' + JSON.stringify(frame) + '\n\n')
    const client = new InProcessApiClient({ fetch: async () => new Response(body) })
    const lifetime = new AbortController()
    const consume = async () => {
      for await (const request of client.events.mux({}, lifetime.signal)) {
        if (exit === 'return') return request
        lifetime.abort()
      }
      return undefined
    }
    const observed = beforeCleanup(consume())
    if (exit === 'return') await expect(observed).resolves.toMatchObject({ rpcId: 'f0' })
    else await expect(observed).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })
})

describe('optional unary server timing', () => {
  it('reports only elapsed time while preserving the response body and default headers', async () => {
    const request = (): Request => new Request('http://x/api/session.list', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'timed-list', method: 'session.list', payload: {} }),
    })
    const ordinary = await toFetchHandler(fakeApi()).fetch(request())
    const timed = await toFetchHandler(fakeApi(), { serverTiming: true }).fetch(request())
    expect(ordinary.headers.get('server-timing')).toBeNull()
    expect(timed.headers.get('server-timing')).toMatch(/^dsh_rpc;dur=\d+\.\d{2}$/)
    expect(timed.status).toBe(ordinary.status)
    expect(await timed.text()).toBe(await ordinary.text())
  })

  it('measures the awaited unary operation without including response consumption', async () => {
    let now = 100
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const api = fakeApi()
      const list = api.sessions.list.bind(api.sessions)
      api.sessions.list = async (request) => { now = 350; return list(request) }
      const handler = toFetchHandler(api, { serverTiming: true })
      const response = await handler.fetch(new Request('http://x/api/session.list', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'timed-list', method: 'session.list', payload: {} }),
      }))
      now = 900
      await response.text()
      expect(response.headers.get('server-timing')).toBe('dsh_rpc;dur=250.00')
    } finally { clock.mockRestore() }
  })

  it('keeps overlapping unary clocks independent', async () => {
    let now = 100
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    let enteredFirst!: () => void
    let enteredSecond!: () => void
    let releaseFirst!: () => void
    let releaseSecond!: () => void
    const firstEntered = new Promise<void>((resolve) => { enteredFirst = resolve })
    const secondEntered = new Promise<void>((resolve) => { enteredSecond = resolve })
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve })
    const pending: Array<Promise<Response>> = []
    try {
      const api = fakeApi()
      const list = api.sessions.list.bind(api.sessions)
      api.sessions.list = async (request) => {
        if (request.rpcId === RpcId('first')) { enteredFirst(); await firstGate }
        else { enteredSecond(); await secondGate }
        return list(request)
      }
      const handler = toFetchHandler(api, { serverTiming: true })
      const request = (rpcId: string): Request => new Request('http://x/api/session.list', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, method: 'session.list', payload: {} }),
      })
      pending.push(handler.fetch(request('first')))
      await firstEntered
      now = 200
      pending.push(handler.fetch(request('second')))
      await secondEntered
      now = 250
      releaseSecond()
      const second = await pending[1]!
      now = 500
      releaseFirst()
      const first = await pending[0]!
      expect(second.headers.get('server-timing')).toBe('dsh_rpc;dur=50.00')
      expect(first.headers.get('server-timing')).toBe('dsh_rpc;dur=400.00')
    } finally {
      releaseFirst()
      releaseSecond()
      await Promise.allSettled(pending)
      clock.mockRestore()
    }
  })

  it('reports unary processing time without exposing a Host crash diagnostic', async () => {
    const response = await toFetchHandler(fakeApi({ crashOn: 'session.list' }), { serverTiming: true }).fetch(
      new Request('http://x/api/session.list', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'crash', method: 'session.list', payload: {} }),
      }),
    )
    expect(response.status).toBe(500)
    expect(await response.text()).toBe('Host request failed.')
    expect(response.headers.get('server-timing')).toMatch(/^dsh_rpc;dur=\d+\.\d{2}$/)
  })

  it('does not label streams or rejected carrier input as unary execution', async () => {
    const handler = toFetchHandler(fakeApi(), { serverTiming: true })
    const invalid = await handler.fetch(new Request('http://x/api/session.list', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not-json',
    }))
    expect(invalid.status).toBe(400)
    expect(invalid.headers.get('server-timing')).toBeNull()
    const stream = await handler.fetch(new Request('http://x/api/events.mux'))
    try {
      expect(stream.headers.get('server-timing')).toBeNull()
    } finally { await stream.body?.cancel() }
  })
})

describe('unary round trip (handler ⇄ client, no network)', () => {
  it('carries a success result and echoes the minted rpcId', async () => {
    const response = await client().sessions.list({})
    expect(response.result).toEqual({ ok: true, value: { items: [] } })
    expect(response.rpcId).toMatch(/[0-9a-f-]{36}/)
  })

  it('keeps unary calls working with browser-style numeric timeout handles', async () => {
    vi.stubGlobal('setTimeout', () => 1)
    try {
      const response = await client().sessions.list({})
      expect(response.result).toEqual({ ok: true, value: { items: [] } })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects a declared unary response that exceeds the carrier budget', async () => {
    const oversized = new InProcessApiClient({
      fetch: async () => new Response('{}', { status: 200, headers: { 'content-length': '99' } }),
    }, undefined, 32)
    await expect(oversized.sessions.list({})).rejects.toBeInstanceOf(ApiResponseTooLargeError)
  })

  it('rejects a unary response budget above the hard maximum', () => {
    expect(() => new InProcessApiClient({ fetch: async () => new Response('{}') }, undefined, 256 * 1024 * 1024 + 1))
      .toThrow(/within 1/u)
  })

  it('cancels a chunked unary response when it crosses the carrier budget', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(123, 125))
        controller.enqueue(Uint8Array.of(1, 2, 3))
      },
      cancel() { cancelled = true },
    })
    const client = new InProcessApiClient({
      fetch: async () => new Response(body, { status: 200 }),
    }, undefined, 4)
    await expect(client.sessions.list({})).rejects.toBeInstanceOf(ApiResponseTooLargeError)
    expect(cancelled).toBe(true)
  })

  it('reads a bounded text response and supports lightweight test transports', async () => {
    await expect(readApiResponseText(new Response('hello'), 5)).resolves.toBe('hello')
    await expect(readApiResponseText({
      text: async () => 'fixture',
    } as unknown as Response, 7)).resolves.toBe('fixture')
  })

  it('reads binary responses without decoding or changing their byte values', async () => {
    const bytes = await readApiResponseBytes(new Response(Uint8Array.of(0, 255, 128, 65)), 4)
    expect(bytes).toEqual(Uint8Array.of(0, 255, 128, 65))
    expect(bytes.buffer).toBeInstanceOf(ArrayBuffer)
    await expect(readApiResponseBytes(new Response(null), 4)).resolves.toEqual(new Uint8Array(0))
  })

  it.each([true, false])('cancels an oversized binary response with declared length %s', async (declared) => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Uint8Array.of(1, 2, 3, 4, 5)) }, cancel,
    })
    const response = new Response(body, declared ? { headers: { 'content-length': '5' } } : undefined)
    await expect(readApiResponseBytes(response, 4)).rejects.toBeInstanceOf(ApiResponseTooLargeError)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('cancels a binary body read while the next chunk is pending', async () => {
    const cancel = vi.fn()
    const reading = Promise.withResolvers<undefined>()
    const body = new ReadableStream<Uint8Array>({ pull() { reading.resolve(undefined) }, cancel })
    const lifetime = new AbortController()
    const result = readApiResponseBytes(new Response(body), 4, lifetime.signal)
    const aborted = expect(result).rejects.toMatchObject({ name: 'AbortError' })
    await reading.promise
    lifetime.abort()
    await aborted
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('rejects an oversized text response before returning its body', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('hello')); controller.enqueue(new TextEncoder().encode('!')) },
      cancel() { cancelled = true },
    })
    await expect(readApiResponseText(new Response(body), 5)).rejects.toBeInstanceOf(ApiResponseTooLargeError)
    expect(cancelled).toBe(true)
  })

  it('keeps a call-addressed turn intact when the ordinary page target would cut its prefix', async () => {
    const api = fakeApi()
    const events = [0, 1, 2].map(seq => ({ event: {
      type: 'user/message' as const, seq: SessionSeq(seq), time: seq,
      surfaceOp: 'append' as const,
      data: { id: MessageId(`00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`), role: 'user' as const, source: { kind: 'user' as const }, content: [{ type: 'text' as const, text: 'x'.repeat(500) }] },
    } })) as ResponseValue<'session.history'>['events']
    api.sessions.history = async request => ({ rpcId: request.rpcId, result: { ok: true, value: { events, hasMore: false } } })
    const client = new InProcessApiClient(toFetchHandler(api, { historyPageTargetBytes: 400 }))
    const page = await client.sessions.history({ sessionId: 'old-session' as never })
    expect(page.result.ok && page.result.value.events.length).toBeLessThan(events.length)
    const addressed = await client.sessions.history({ sessionId: 'old-session' as never, toolCallId: 'old-call' as never })
    expect(addressed.result).toEqual({ ok: true, value: { events, hasMore: false } })
    const invalid = await client.sessions.history({ sessionId: 'old-session' as never, toolCallId: 'old-call' as never, beforeSeq: 2 })
    expect(invalid.result).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })

  it('bounds the optional prepared tail, checks its exact binding and propagates a refused read', async () => {
    const api = fakeApi()
    const id = SessionId('controlled')
    const workspace = { workspaceId: 'exact' as never, title: 'W', path: '/w', sessionIds: [], createdAt: 't', updatedAt: 't' }
    const create = vi.spyOn(api.sessions, 'create').mockImplementation(async request =>
      ({ rpcId: request.rpcId, result: { ok: true, value: { sessionId: id, workspace } } }))
    const history = vi.spyOn(api.sessions, 'history').mockImplementation(async request =>
      ({ rpcId: request.rpcId, result: { ok: true, value: SCRIPTED_HISTORY_PAGE } }))
    const call = async (body: object, bounded = false, trace = false, preparedHistoryMessages?: number) => {
      const handler = toFetchHandler(api, { ...(bounded ? { historyPageTargetBytes: 64 } : {}),
        ...(preparedHistoryMessages === undefined ? {} : { preparedHistoryMessages }) })
      const response = await handler.fetch('http://test/api/prepare/v1/session.create', { method: 'POST',
        headers: { 'content-type': 'application/json', ...(trace ? { 'x-dsh-operation-id': '00000000-0000-4000-8000-000000000001' } : {}) },
        body: JSON.stringify({ type: 'client-request', rpcId: 'qa', method: 'session.create', payload: body }) })
      const timing = response.headers.get('x-dsh-host-prepare-ms')
      if (trace) {
        if (timing === null) throw new Error('Missing prepared response timing')
        expect(JSON.parse(timing) as { bodyMs: number; sessionMs: number; initialHistoryMs: number }).toEqual({
          bodyMs: expect.any(Number) as number, sessionMs: expect.any(Number) as number, initialHistoryMs: expect.any(Number) as number,
        })
      } else expect(timing).toBeNull()
      const envelope = await response.json() as { result: {
        ok: boolean
        value?: { sessionId?: string; initialHistory?: unknown }
        error?: { code: string }
      } }
      return envelope.result
    }
    const exact = { sessionId: id, draftId: 'draft-qa', workspaceId: workspace.workspaceId, includeWorkspace: true, includeInitialHistory: true }
    expect((await call({ ...exact, draftId: undefined })).error?.code).toBe('bad-request')
    expect(create).not.toHaveBeenCalled()
    expect((await call({ ...exact, workspaceId: 'wrong' })).error?.code).toBe('bad-request')
    expect(history).not.toHaveBeenCalled()
    expect((await call({ ...exact, includeInitialHistory: undefined })).value?.initialHistory).toBeUndefined()
    expect(history).not.toHaveBeenCalled()
    expect((await call(exact, true, true)).value).toEqual({ sessionId: id, workspace })
    expect(history.mock.calls[0]?.[0].payload).toEqual({ sessionId: id, detail: 'conversation', onlyActive: true })
    expect((await call(exact, false, false, 2)).value?.initialHistory).toBeDefined()
    expect(history.mock.calls[1]?.[0].payload).toEqual({ sessionId: id, detail: 'conversation', onlyActive: true, maxMessages: 2 })
    history.mockImplementationOnce(async request => ({ rpcId: request.rpcId, result: { ok: false,
      error: { code: 'collaboration-forbidden', message: 'access revoked', details: { action: 'read', reason: 'forbidden', sessionId: id } } } }))
    expect((await call(exact)).error?.code).toBe('collaboration-forbidden')
  })

  it('limits prepared conversation tails while preserving older, full-detail and ordinary history reads', async () => {
    const api = fakeApi()
    const history = vi.spyOn(api.sessions, 'history')
    const handler = toFetchHandler(api, { preparedHistoryMessages: 2 })
    const sessionId = 'scripted-history'
    const request = async (payload: object, prepared = true) => {
      const path = prepared ? '/api/prepare/v1/session.history' : '/api/session.history'
      const response = await handler.fetch('http://test' + path, { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'qa', method: 'session.history', payload: { sessionId, ...payload } }) })
      return (await response.json() as { result: { ok: boolean; error?: { code: string } } }).result
    }
    for (const { input, expected, prepared } of [
      { input: { detail: 'conversation', maxMessages: 50 }, expected: { maxMessages: 2 }, prepared: true },
      { input: { detail: 'conversation' }, expected: { maxMessages: 2 }, prepared: true },
      { input: { detail: 'conversation', maxMessages: 1 }, expected: { maxMessages: 1 }, prepared: true },
      { input: { detail: 'conversation', maxMessages: 50, beforeSeq: 1 }, expected: { maxMessages: 50, beforeSeq: 1 }, prepared: true },
      { input: { detail: 'conversation', maxMessages: 50 }, expected: { maxMessages: 50 }, prepared: false },
      { input: { detail: 'full', maxMessages: 50 }, expected: { maxMessages: 50 }, prepared: true },
    ]) {
      expect((await request(input, prepared)).ok).toBe(true)
      expect(history.mock.lastCall?.[0].payload).toEqual({ sessionId, ...input, ...expected, ...(prepared ? { onlyActive: true } : {}) })
    }
    expect((await request({ detail: 'conversation', maxMessages: 0 })).error?.code).toBe('bad-request')
    expect(history).toHaveBeenCalledTimes(6)
    expect(() => toFetchHandler(api, { preparedHistoryMessages: -1 })).toThrow('preparedHistoryMessages')
  })

  it('packs session history on Fetch and restores the exact logical page for IApiClient', async () => {
    const handler = toFetchHandler(fakeApi())
    const request = {
      type: 'client-request',
      rpcId: 'session-history-wire',
      method: 'session.history',
      payload: { sessionId: 'scripted-history' },
    }
    const directResponse = await handler.fetch(new Request('http://x/api/session.history', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    }))
    const directBody = await directResponse.json() as {
      result: { ok: boolean; value: { records?: Array<{ event?: unknown }>; events?: unknown } }
    }

    expect(directBody.result.ok).toBe(true)
    expect(directBody.result.value).toHaveProperty('records')
    expect(directBody.result.value.records?.every(record => record.event !== undefined)).toBe(true)
    expect(directBody.result.value).not.toHaveProperty('events')

    const response = await new InProcessApiClient(handler).sessions.history({
      sessionId: 'scripted-history' as never,
    })
    expect(response.result).toStrictEqual({ ok: true, value: SCRIPTED_HISTORY_PAGE })
    expect(response.responseBytes).toBe(new TextEncoder().encode(JSON.stringify({
      ...directBody, rpcId: response.rpcId,
    })).byteLength)
    expect(directBody).not.toHaveProperty('responseBytes')
  })

  it('carries the tail-page projections block through the wire schema (Zod must not strip it)', async () => {
    const response = await client().sessions.history({ sessionId: 'with-projections' as never })
    expect(response.result.ok).toBe(true)
    if (response.result.ok) {
      expect(response.result.value.projections).toEqual(
        { asOfSeq: 9, values: { todos: [{ content: 'current', status: 'in_progress' }] } },
      )
    }
  })

  it('carries a business error as 200 + error result', async () => {
    const response = await client().sessions.history({ sessionId: 'missing' as never })
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('session-not-found')
  })

  it('covers create/prompt/updateQueue/cancel/describe passthrough', async () => {
    const c = client()
    expect((await c.sessions.search({ query: 'fixture' })).result).toEqual({
      ok: true,
      value: { items: [{ sessionId: 's1', snippet: 'fixture match' }], hasMore: false },
    })
    expect((await c.sessions.create({})).result.ok).toBe(true)
    expect((await c.sessions.models({ sessionId: 's' as never })).result.ok).toBe(true)
    const selected = await c.sessions.selectModel({
      sessionId: 's' as never,
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      reasoningEffort: 'max',
    })
    expect(selected.result).toMatchObject({
      ok: true,
      value: {
        selected: {
          provider: 'deepseek-official',
          model: 'deepseek-v4-flash',
          reasoningEffort: 'max',
        },
      },
    })
    const renamed = await c.sessions.rename({ sessionId: 's' as never, title: 'named' })
    expect(renamed.result).toMatchObject({ ok: true, value: { title: 'named', seq: 0 } })
    expect((await c.sessions.prompt({ sessionId: 's' as never, mode: 'queue', content: [{ type: 'text', text: 'x' }] })).result.ok).toBe(true)
    expect((await c.sessions.attachment({ sessionId: 's' as never, attachmentId: 'a' as never })).result.ok).toBe(true)
    expect((await c.sessions.updateQueue({
      sessionId: 's' as never,
      itemId: 'item-1' as never,
      action: { kind: 'remove' },
    })).result.ok).toBe(true)
    expect((await c.sessions.cancel({ sessionId: 's' as never })).result.ok).toBe(true)
    expect((await c.host.describe({})).result.ok).toBe(true)
  })

  it('round-trips the agent-preset native-open hand-off', async () => {
    const c = client()

    // The roster and authoring calls moved to the generated Remote surface;
    // the carrier keeps only the native-open hand-off.
    expect((await c.agentPresets.openDocument({ agentPreset: 'mine' })).result)
      .toEqual({ ok: true, value: { opened: true } })
  })

  it('round-trips the native picker without the default unary timeout', async () => {
    const api = fakeApi()
    api.host.pickDirectory = async (request) => {
      await new Promise(resolve => setTimeout(resolve, 15))
      return { rpcId: request.rpcId, result: { ok: true, value: { path: '/tmp/project' } } }
    }
    const response = await client(api, 1).host.pickDirectory({})
    expect(response.result).toEqual({ ok: true, value: { path: '/tmp/project' } })
  })

  it('round-trips the browse listing and creation calls through the wire form', async () => {
    const c = client()
    const listed = await c.host.listDirectory({ path: '/w' })
    expect(listed.result).toEqual({
      ok: true,
      value: { path: '/w', home: '/w', crumbs: [{ name: '/', path: '/', hidden: false }], entries: [], truncated: false },
    })
    const home = await c.host.listDirectory({})
    expect(home.result).toMatchObject({ ok: true, value: { home: '/w' } })
    const created = await c.host.createDirectory({ path: '/w', name: 'fresh' })
    expect(created.result).toEqual({ ok: true, value: { path: '/w/new' } })
  })

  it('round-trips host.openPath through the wire form', async () => {
    const api = fakeApi()
    let opened: string | undefined
    api.host.openPath = async (request) => {
      opened = request.payload.path
      return { rpcId: request.rpcId, result: { ok: true, value: { opened: true as const } } }
    }
    const response = await client(api).host.openPath({ path: '/tmp/a.txt' })
    expect(opened).toBe('/tmp/a.txt')
    expect(response.result).toEqual({ ok: true, value: { opened: true } })
  })

  it('round-trips host.openPath action/application and host.fileApplications through the wire form', async () => {
    const api = fakeApi()
    let chosen: { path: string; action?: string; application?: string } | undefined
    api.host.openPath = async (request) => {
      chosen = request.payload
      return { rpcId: request.rpcId, result: { ok: true, value: { opened: true as const } } }
    }
    const c = client(api)
    expect((await c.host.openPath({ path: '/tmp/a.txt', action: 'reveal' })).result.ok).toBe(true)
    expect(chosen).toEqual({ path: '/tmp/a.txt', action: 'reveal' })
    expect((await c.host.openPath({ path: '/tmp/a.txt', action: 'open', application: 'app.one' })).result.ok).toBe(true)
    expect(chosen).toEqual({ path: '/tmp/a.txt', action: 'open', application: 'app.one' })
    const served = await c.host.fileApplications({ path: '/tmp/a.txt' })
    expect(served.result).toEqual({ ok: true, value: { applications: [{ id: 'app.one', name: 'One', default: true, icon: null }] } })
  })

  it('round-trips the skill catalog, current source, and missing preview through the wire form', async () => {
    const c = client()
    const skills = await c.skills.list({ sessionId: 's' as never })
    expect(skills.result).toEqual({ ok: true, value: { skills: [{ name: 'commit-helper', description: 'Git commits', modelInvocable: true }] } })
    expect((await c.skills.get({ sessionId: 's' as never, name: 'commit-helper' })).result).toEqual({
      ok: true, value: { skill: {
        name: 'commit-helper', description: 'Git commits', contentMarkdown: '# Commits\n\nReview the diff.\n',
      } },
    })
    expect((await c.skills.get({ sessionId: 's' as never, name: 'missing' })).result).toEqual({ ok: true, value: {} })
  })

  it('lets host.pickDirectory finish after the 30-second default unary deadline', async () => {
    vi.useFakeTimers()
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
      const controller = new AbortController()
      setTimeout(() => {
        controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
      }, milliseconds)
      return controller.signal
    })
    try {
      const api = fakeApi()
      api.host.pickDirectory = async (request) => {
        await new Promise(resolve => setTimeout(resolve, 30_001))
        return { rpcId: request.rpcId, result: { ok: true, value: { path: '/tmp/slow' } } }
      }
      const execution = client(api).host.pickDirectory({})
      const assertion = expect(execution).resolves.toMatchObject({
        result: { ok: true, value: { path: '/tmp/slow' } },
      })

      await Promise.all([
        vi.advanceTimersByTimeAsync(30_001),
        assertion,
      ])
      expect(timeoutSpy).not.toHaveBeenCalled()
    } finally {
      timeoutSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('round-trips the subagent domain through the wire form', async () => {
    const c = client()
    expect((await c.subagents.history({
      parentSessionId: 'parent' as never,
      childSessionId: 'child' as never,
      mode: 'one-shot',
    })).result).toEqual({ ok: true, value: { events: [], hasMore: false } })
  })

  it('restores the exact logical subagent history page from packed Fetch records', async () => {
    const handler = toFetchHandler(fakeApi())
    const response = await new InProcessApiClient(handler).subagents.history({
      parentSessionId: 'parent' as never,
      childSessionId: 'scripted-history' as never,
      mode: 'one-shot',
    })

    expect(response.result).toStrictEqual({ ok: true, value: SCRIPTED_HISTORY_PAGE })
  })

  it('keeps caller and connection aborts on a deadline-exempt unary', async () => {
    const api = fakeApi()
    const started = Promise.withResolvers<AbortSignal>()
    api.host.pickDirectory = async (request, signal) => {
      started.resolve(signal)
      if (!signal.aborted) {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
      return {
        rpcId: request.rpcId,
        result: { ok: false, error: { code: 'cancelled', message: 'aborted', details: {} } },
      }
    }
    const controller = new AbortController()
    const execution = client(api).host.pickDirectory({}, controller.signal)
    const handlerSignal = await started.promise

    controller.abort(new Error('connection closed'))

    await expect(execution).rejects.toThrow('connection closed')
    expect(handlerSignal.aborted).toBe(true)
  })

  it('returns a correlated cancellation before an unadmitted unary call reaches the Host', async () => {
    const api = fakeApi()
    const list = vi.spyOn(api.sessions, 'list')
    const controller = new AbortController()
    const response = toFetchHandler(api).fetch(new Request('http://x/api/session.list', {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
      body: JSON.stringify({ type: 'client-request', rpcId: 'cancelled-list', method: 'session.list', payload: {} }),
    }))
    controller.abort()
    expect(await (await response).json()).toMatchObject({
      rpcId: 'cancelled-list', result: { ok: false, error: { code: 'cancelled' } },
    })
    expect(list).not.toHaveBeenCalled()
  })

  it.each(['session.search', 'host.pickDirectory'] as const)('propagates the carrier Request signal to a running %s', async (method) => {
    const api = fakeApi()
    const started = Promise.withResolvers<AbortSignal>()
    const finish = Promise.withResolvers<undefined>()
    const running = vi.fn(async (request: RpcRequest<unknown>, signal: AbortSignal) => {
      started.resolve(signal)
      await finish.promise
      return {
        rpcId: request.rpcId,
        result: { ok: false as const, error: { code: 'cancelled' as const, message: 'aborted', details: {} } },
      }
    })
    if (method === 'session.search') api.sessions.search = running
    else api.host.pickDirectory = running
    const controller = new AbortController()
    const payload = method === 'session.search' ? { query: 'notes' } : {}
    const req = new Request('http://x/api/' + method, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
      body: JSON.stringify({ type: 'client-request', rpcId: 'in-progress', method, payload }),
    })
    const pending = toFetchHandler(api).fetch(req)
    try {
      const signal = await started.promise
      expect(running).toHaveBeenCalledOnce()
      expect(signal).toBe(req.signal)
      expect(signal.aborted).toBe(false)
      controller.abort(new Error('view closed'))
      expect(signal.reason).toBe(controller.signal.reason)
    } finally {
      finish.resolve(undefined)
    }
    expect(await (await pending).json()).toMatchObject({ rpcId: 'in-progress', result: { error: { code: 'cancelled' } } })
  })
})

describe('handler carrier-layer statuses', () => {
  const handler = toFetchHandler(fakeApi())

  it('404s unknown paths and non-POST non-stream methods', async () => {
    expect((await handler.fetch(new Request('http://x/other', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))).status).toBe(404)
    expect((await handler.fetch(new Request('http://x/api/session.list', { method: 'GET' }))).status).toBe(404)
    expect((await handler.fetch(new Request('http://x/api/no.such', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'r', method: 'no.such', payload: {} }) }))).status).toBe(404)
  })

  it('400s a non-JSON body', async () => {
    const response = await handler.fetch(new Request('http://x/api/session.list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not json' }))
    expect(response.status).toBe(400)
  })

  it('rejects a malformed envelope with bad-request and the invalid-request sentinel rpcId', async () => {
    const response = await handler.fetch(new Request('http://x/api/session.list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nope: true }) }))
    expect(response.status).toBe(200)
    const body = await response.json() as { rpcId: string; result: { ok: boolean; error?: { code: string } } }
    expect(body.rpcId).toBe('invalid-request')
    expect(body.result.error?.code).toBe('bad-request')
  })

  it('rejects a method/path mismatch echoing the envelope rpcId', async () => {
    const body = JSON.stringify({ type: 'client-request', rpcId: 'r-9', method: 'session.cancel', payload: {} })
    const response = await handler.fetch(new Request('http://x/api/session.list', { method: 'POST', headers: { 'content-type': 'application/json' }, body }))
    const parsed = await response.json() as { rpcId: string; result: { error?: { message: string } } }
    expect(parsed.rpcId).toBe('r-9')
    expect(parsed.result.error?.message).toContain('does not match path')
  })

  it('rejects an invalid payload with the zod issues attached', async () => {
    const body = JSON.stringify({ type: 'client-request', rpcId: 'r-10', method: 'session.cancel', payload: {} })
    const response = await handler.fetch(new Request('http://x/api/session.cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body }))
    const parsed = await response.json() as { result: { error?: { code: string; details: { issues: unknown[] } } } }
    expect(parsed.result.error?.code).toBe('bad-request')
    expect(parsed.result.error?.details.issues.length).toBeGreaterThan(0)
  })

  it('500s when the impl itself throws', async () => {
    const crashing = toFetchHandler(fakeApi({ crashOn: 'session.list' }))
    const body = JSON.stringify({ type: 'client-request', rpcId: 'r-11', method: 'session.list', payload: {} })
    const response = await crashing.fetch(new Request('http://x/api/session.list', { method: 'POST', headers: { 'content-type': 'application/json' }, body }))
    expect(response.status).toBe(500)
    expect(await response.text()).toBe('Host request failed.')
  })

  it('routes /api/respond, rejecting malformed client-responses as a receipt', async () => {
    const good = JSON.stringify({ type: 'client-response', rpcId: 'known', result: { ok: true, value: null } })
    const goodReceipt: unknown = await (await handler.fetch(new Request('http://x/api/respond', { method: 'POST', headers: { 'content-type': 'application/json' }, body: good }))).json()
    expect(goodReceipt).toEqual({ accepted: true })
    const bad = JSON.stringify({ type: 'client-request', rpcId: 'r', method: 'x', payload: {} })
    const badReceipt: unknown = await (await handler.fetch(new Request('http://x/api/respond', { method: 'POST', headers: { 'content-type': 'application/json' }, body: bad }))).json()
    expect(badReceipt).toEqual({ accepted: false, reason: 'bad-response' })
  })

  it('accepts (url, init) form fetch invocation', async () => {
    const body = JSON.stringify({ type: 'client-request', rpcId: 'r-12', method: 'session.list', payload: {} })
    const response = await handler.fetch('http://x/api/session.list', { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    expect(response.status).toBe(200)
  })

  it('applies method, headers, body and cancellation overrides to a Request', async () => {
    const api = fakeApi()
    const list = vi.spyOn(api.sessions, 'list')
    const handler = toFetchHandler(api)
    const base = new Request('http://host/api/session.list')
    const init = { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'override', method: 'session.list', payload: {} }) }
    expect(await (await handler.fetch(base, init)).json()).toMatchObject({ rpcId: 'override', result: { ok: true } })
    const cancelled = await handler.fetch(new Request(base, init), { signal: AbortSignal.abort() })
    expect(await cancelled.json()).toMatchObject({ rpcId: 'override', result: { ok: false, error: { code: 'cancelled' } } })
    expect(list).toHaveBeenCalledOnce()
  })

  it('rejects an oversized unary request body before JSON parsing', async () => {
    const handler = toFetchHandler(fakeApi(), { requestBodyMaxBytes: 8 })
    const response = await handler.fetch(new Request('http://x/api/session.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload: '123456789' }),
    }))
    expect(response.status).toBe(413)
  })
})

describe('SSE streams through the carrier', () => {
  it('skips inconsistent methods before delivering a frame to subscribers and envelope observers', async () => {
    const payload = { type: 'session/subscribed', sessionId: 's', lastSeq: -1 }
    const frame = { type: 'server-request', rpcId: 'current', method: payload.type, payload }
    const events = [{ ...frame, rpcId: 'mismatch', method: 'session/event' }, frame]
    const client = new InProcessApiClient({ fetch: async () => new Response(events.map(item => 'data: ' + JSON.stringify(item) + '\n\n').join('')) })
    const messages: RpcMessage[] = []
    const unsubscribe = client.subscribeEnvelopes((batch) => { messages.push(...batch) })
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await collect(client.events.mux({}, new AbortController().signal))).toEqual([{ rpcId: 'current', payload }])
      expect(messages).toEqual([frame])
      expect(report).toHaveBeenCalledOnce()
    } finally {
      unsubscribe()
      report.mockRestore()
    }
  })

  it('yields mux frames as ServerRequest narrow forms and completes', async () => {
    const ac = new AbortController()
    const frames = await collect(client().events.mux({}, ac.signal))
    expect(frames).toHaveLength(1)
    expect(frames[0]?.payload).toMatchObject({ type: 'session/subscribed' })
    expect(frames[0]?.rpcId).toBe('frame-0')
  })

  it('yields host frames', async () => {
    const ac = new AbortController()
    const frames = await collect(client().events.host({}, ac.signal))
    expect(frames[0]?.payload).toMatchObject({ type: 'host/session-removed' })
  })

  it('drops frames after the consumer aborts mid-stream', async () => {
    const many = Array.from({ length: 50 }, (_, i): MuxFrame => ({ type: 'session/subscribed', sessionId: `s${String(i)}` as never, lastSeq: i }))
    const ac = new AbortController()
    const received: RpcRequest<MuxFrame>[] = []
    for await (const envelope of client(fakeApi({ muxFrames: many })).events.mux({}, ac.signal)) {
      received.push(envelope)
      if (received.length === 2) break // generator return → reader.cancel path
    }
    expect(received).toHaveLength(2)
  })

  it('closes the underlying frame generator when the SSE response body is cancelled', async () => {
    let returned = false
    const api = fakeApi()
    api.events.mux = (_request, signal) => (async function * (): AsyncGenerator<RpcRequest<MuxFrame>> {
      try {
        yield { rpcId: RpcId('cancel-me'), payload: { type: 'session/subscribed', sessionId: 's' as never, lastSeq: -1 } }
        await new Promise<undefined>((resolve) => {
          signal.addEventListener('abort', () => { resolve(undefined) }, { once: true })
        })
      } finally {
        returned = true
      }
    })()
    const response = await toFetchHandler(api).fetch(new Request('http://x/api/events.mux'))
    const reader = response.body?.getReader()
    if (reader === undefined) throw new Error('SSE response did not expose a body')
    await reader.read()
    await reader.cancel()
    await vi.waitFor(() => { expect(returned).toBe(true) })
  })

  it('swallows a reader.cancel rejection on early exit', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const frame = { type: 'server-request', rpcId: 'f0', method: 'session/subscribed', payload: { type: 'session/subscribed', sessionId: 's', lastSeq: -1 } }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
        // stream intentionally left open: the consumer breaks first
      },
      cancel() {
        throw new Error('cancel refused')
      },
    })
    const c = new InProcessApiClient({ fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }) })
    const received: RpcRequest<MuxFrame>[] = []
    for await (const envelope of c.events.mux({}, new AbortController().signal)) {
      received.push(envelope)
      break
    }
    expect(received).toHaveLength(1)
  })

  it('surfaces a mid-stream impl failure as one stream/error frame, then the stream ends', async () => {
    const api = fakeApi()
    api.events.mux = (_request, _signal) => (async function * (): AsyncGenerator<RpcRequest<MuxFrame>> {
      yield { rpcId: RpcId('f0'), payload: { type: 'session/subscribed', sessionId: 's' as never, lastSeq: -1 } }
      throw new Error('stream source died')
    })()
    const frames = await collect(client(api).events.mux({}, new AbortController().signal))
    expect(frames).toHaveLength(2)
    expect(frames[1]?.payload).toMatchObject({ type: 'stream/error', error: { code: 'internal' } })
  })

  it('applies SSE pull backpressure instead of eagerly draining the frame generator', async () => {
    let yielded = 0
    const api = fakeApi()
    api.events.mux = (_request, signal) => (async function * (): AsyncGenerator<RpcRequest<MuxFrame>> {
      for (let i = 0; i < 20; i += 1) {
        if (signal.aborted) return
        yielded += 1
        yield { rpcId: RpcId(`bp-${String(i)}`), payload: { type: 'session/subscribed', sessionId: `s${String(i)}` as never, lastSeq: i } }
      }
    })()
    const response = await toFetchHandler(api).fetch(new Request('http://x/api/events.mux'))
    const reader = response.body?.getReader()
    if (reader === undefined) throw new Error('SSE response did not expose a body')
    try {
      // Opening the stream only enqueues `: connected`; generator must not drain while unread.
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))
      expect(yielded).toBe(0)

      // Reading the `: connected` prelude triggers at most one demand pull.
      const first = await reader.read()
      expect(new TextDecoder().decode(first.value)).toBe(': connected\n\n')
      await new Promise(resolve => setImmediate(resolve))
      expect(yielded).toBe(1)

      // Reading frame 0 pulls at most frame 1; remaining frames stay backpressured.
      const second = await reader.read()
      expect(new TextDecoder().decode(second.value)).toContain('bp-0')
      await new Promise(resolve => setImmediate(resolve))
      expect(yielded).toBeLessThanOrEqual(2)
    } finally {
      await reader.cancel()
    }
  })

  it('ignores a pending generator rejection after the SSE response body is cancelled', async () => {
    const rejectNext = Promise.withResolvers<never>()
    const api = fakeApi()
    api.events.mux = () => ({
      [Symbol.asyncIterator]() {
        return {
          next: () => rejectNext.promise,
          return: () => Promise.resolve({ done: true as const, value: undefined }),
        }
      },
    })
    const response = await toFetchHandler(api).fetch(new Request('http://x/api/events.mux'))
    const reader = response.body?.getReader()
    if (reader === undefined) throw new Error('SSE response did not expose a body')
    // Read `: connected` so pull() enters iterator.next() and awaits rejectNext.promise.
    await reader.read()
    await reader.cancel()
    rejectNext.reject(new Error('late source failure after cancel'))
    await new Promise(resolve => setImmediate(resolve))
  })

  it('rejects an unterminated SSE frame at EOF', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0"}'))
        controller.close()
      },
    })
    const c = new InProcessApiClient({
      fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    })
    await expect(collect(c.events.mux({}, new AbortController().signal))).rejects.toThrow(/truncated SSE frame/)
  })

  it('rejects an SSE frame that exceeds the retained buffer budget', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(8 * 1024 * 1024 + 1)))
        controller.close()
      },
    })
    const c = new InProcessApiClient({
      fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    })
    await expect(collect(c.events.mux({}, new AbortController().signal))).rejects.toThrow(/exceeds 8388608 bytes/)
  })

  it('bounds each SSE frame independently when a large burst arrives in one read', async () => {
    const message = 'x'.repeat(4 * 1024 * 1024)
    const makeFrame = (rpcId: string): string => `data: ${JSON.stringify({
      type: 'server-request',
      rpcId,
      method: 'stream/error',
      payload: { type: 'stream/error', error: { code: 'internal', message, details: {} } },
    })}\n\n`
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(makeFrame('burst-1') + makeFrame('burst-2')))
        controller.close()
      },
    })
    const c = new InProcessApiClient({
      fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    })
    const frames = await collect(c.events.mux({}, new AbortController().signal))
    expect(frames).toHaveLength(2)
    expect(frames.map(frame => frame.rpcId)).toEqual(['burst-1', 'burst-2'])
  })

  it('assembles a highly fragmented SSE frame without copying its prefix per read', async () => {
    const frame = `data: ${JSON.stringify({
      type: 'server-request',
      rpcId: 'fragmented',
      method: 'session/subscribed',
      payload: { type: 'session/subscribed', sessionId: 'fragmented', lastSeq: -1 },
    })}\n\n`
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder()
        for (const character of frame) controller.enqueue(encoder.encode(character))
        controller.close()
      },
    })
    const c = new InProcessApiClient({
      fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    })
    await expect(collect(c.events.mux({}, new AbortController().signal))).resolves.toMatchObject([
      { rpcId: 'fragmented', payload: { type: 'session/subscribed' } },
    ])
  })

  it('keeps an SSE data line break inside a frame when transport chunks split there', async () => {
    const json = JSON.stringify({
      type: 'server-request',
      rpcId: 'split-data',
      method: 'session/subscribed',
      payload: { type: 'session/subscribed', sessionId: 'split-data', lastSeq: -1 },
    })
    const encoder = new TextEncoder()
    const chunks = [
      encoder.encode(`data: ${json.slice(0, 12)}\n`),
      encoder.encode(`data: ${json.slice(12)}\n\n`),
    ]
    let cursor = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks[cursor++]
        if (next === undefined) controller.close()
        else controller.enqueue(next)
      },
    })
    const c = new InProcessApiClient({
      fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    })
    await expect(collect(c.events.mux({}, new AbortController().signal))).resolves.toMatchObject([
      { rpcId: 'split-data', payload: { type: 'session/subscribed' } },
    ])
  })
})

describe('client respond and transport failures', () => {
  it('passes a client-response through and parses the receipt', async () => {
    const receipt = await client().respond({ type: 'client-response', rpcId: RpcId('known'), result: { ok: true, value: null } })
    expect(receipt).toEqual({ accepted: true })
    const late = await client().respond({ type: 'client-response', rpcId: RpcId('late'), result: { ok: true, value: null } })
    expect(late).toEqual({ accepted: false, reason: 'not-pending' })
  })

  it('throws on non-OK unary and respond and stream transport', async () => {
    const broken = new InProcessApiClient({ fetch: async () => new Response('down', { status: 503 }) })
    await expect(broken.sessions.list({})).rejects.toThrow('transport failure for /api/session.list: HTTP 503')
    await expect(broken.sessions.list({})).rejects.toBeInstanceOf(ApiTransportError)
    await expect(broken.respond({ type: 'client-response', rpcId: RpcId('r'), result: { ok: true, value: null } }))
      .rejects.toThrow('transport failure for /api/respond')
    await expect(collect(broken.events.mux({}, new AbortController().signal))).rejects.toThrow('transport failure for /api/events.mux')
  })

  it('throws on an rpcId echo mismatch', async () => {
    const lying = new InProcessApiClient({
      fetch: async () => Response.json({ type: 'server-response', rpcId: 'someone-else', result: { ok: true, value: { items: [] } } }),
    })
    await expect(lying.sessions.list({})).rejects.toThrow('rpcId mismatch')
  })
})

describe('envelope observation', () => {
  it('batches envelopes per microtask and isolates a throwing listener', async () => {
    const c = client()
    const batches: (readonly RpcMessage[])[] = []
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const unsubscribeThrowing = c.subscribeEnvelopes(() => { throw new Error('observer bug') })
    const unsubscribe = c.subscribeEnvelopes((batch) => { batches.push(batch) })
    await c.sessions.list({})
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    // request and response tap in separate microtask windows (the await between
    // them yields), so both arrive but batch count is timing-defined
    expect(batches.flatMap(batch => batch.map(message => message.type))).toEqual(['client-request', 'server-response'])
    expect(errorSpy).toHaveBeenCalled()
    unsubscribe()
    unsubscribeThrowing()
    errorSpy.mockRestore()
  })

  it('skips buffering entirely with no listeners and after unsubscribe', async () => {
    const c = client()
    const seen: RpcMessage[] = []
    const unsubscribe = c.subscribeEnvelopes((batch) => { seen.push(...batch) })
    unsubscribe()
    await c.sessions.list({})
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(seen).toHaveLength(0)
  })

  it('coalesces multiple calls in one microtask window into one flush', async () => {
    const c = client()
    const batches: (readonly RpcMessage[])[] = []
    const unsubscribe = c.subscribeEnvelopes((batch) => { batches.push(batch) })
    try {
      const calls = Promise.all([c.sessions.list({}), c.host.describe({})])
      expect(batches).toHaveLength(0)
      await Promise.resolve()
      expect(batches).toMatchObject([[
        { type: 'client-request', method: 'session.list' },
        { type: 'client-request', method: 'host.describe' },
      ]])
      const results = await calls
      const replies = batches.slice(1).flat()
      expect(replies.map(message => message.type)).toEqual(['server-response', 'server-response'])
      expect(replies.map(message => message.rpcId).sort()).toEqual(results.map(result => result.rpcId).sort())
    } finally {
      unsubscribe()
    }
  })
})

describe('resolveBase', () => {
  it('prefers a real location.origin and falls back to the internal authority', async () => {
    class Probe extends AbstractApiClient {
      urls: string[] = []
      protected async doFetch(input: URL): Promise<Response> {
        this.urls.push(input.href)
        return Response.json({ type: 'server-response', rpcId: this.lastMinted, result: { ok: true, value: { items: [] } } })
      }

      lastMinted = ''
      protected override mintRpcId(): ReturnType<AbstractApiClient['mintRpcId']> {
        const id = super.mintRpcId()
        this.lastMinted = id
        return id
      }
    }
    const probe = new Probe()
    await probe.sessions.list({})
    expect(probe.urls[0]).toMatch(/^http:\/\/dsh\.internal\//)

    const globalWithLocation = globalThis as { location?: { origin?: string } }
    globalWithLocation.location = { origin: 'http://host.example' }
    try {
      const probe2 = new Probe()
      await probe2.sessions.list({})
      expect(probe2.urls[0]).toMatch(/^http:\/\/host\.example\//)
      globalWithLocation.location = { origin: 'null' } // sandboxed iframe shape
      const probe3 = new Probe()
      await probe3.sessions.list({})
      expect(probe3.urls[0]).toMatch(/^http:\/\/dsh\.internal\//)
    } finally {
      delete globalWithLocation.location
    }
  })
})
