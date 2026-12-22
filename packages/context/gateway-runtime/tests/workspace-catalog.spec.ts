/** Settled Workspace metadata publication, coalescing and scope-owned cancellation. @module */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { publishWorkspaceCatalog } from '../src/workspace-catalog.ts'
import type { SessionSummary } from '@deepseek-ai/dsh-host-apiproxy/api'

it('publishes personal roots and forked peers, including ungrouped histories, without subagents, archived rows or log contents', async () => {
  const ctx = new Context()
  await ctx.plugin(() => {}).await()
  ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: ['archived'] } as never)
  const published = Promise.withResolvers<Record<string, unknown>>()
  const request = vi.fn(async (_url: string, init: RequestInit) => {
    published.resolve(JSON.parse(init.body as string) as Record<string, unknown>)
    return Response.json({ synchronized: true })
  })
  const root = { sessionId: SessionId('ungrouped'), cwd: '/home/me', updatedAt: 1, running: true, blank: false,
    visibleContentSeq: 4, projections: { asOfSeq: 4, values: { title: 'Personal title', sessionListMetadata: { blank: false, visibleContentSeq: 4, lastPromptAt: 1 } } } }
  const read = vi.fn(async () => [root, { ...root, sessionId: SessionId('archived') },
    { ...root, sessionId: SessionId('forked'), parentSessionId: SessionId('ungrouped') },
    { ...root, sessionId: SessionId('agent'), parentSessionId: SessionId('ungrouped'), origin: 'subagent' }] satisfies SessionSummary[])
  try {
    publishWorkspaceCatalog(ctx, { identity: { generation: 1 }, request }, 1000, read)
    expect(await published.promise).toEqual({ revision: 1, items: [], conversations: [
      { sessionId: 'ungrouped', cwd: '/home/me', updatedAt: 1, blank: false, visibleContentSeq: 4, title: 'Personal title', lastPromptAt: 1 },
      { sessionId: 'forked', cwd: '/home/me', updatedAt: 1, blank: false, visibleContentSeq: 4, title: 'Personal title', lastPromptAt: 1 },
    ] })
    expect(read).toHaveBeenCalledOnce()
  } finally { await ctx.fiber.dispose() }
})

it('republishes project workspace metadata after a temporary failure without a new workspace event', async () => {
  const ctx = new Context()
  ctx.provide('workspaceRegistry', { list: () => [] } as never)
  await ctx.plugin(() => {}).await()
  const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValue(Response.json({}))
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.useFakeTimers()
  try {
    publishWorkspaceCatalog(ctx, { identity: { generation: 1 }, request }, 1000)
    await vi.advanceTimersByTimeAsync(5000)
    expect(request).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers(); log.mockRestore(); await ctx.fiber.dispose() }
})

it('coalesces registry changes behind one publication and publishes only the latest metadata', async () => {
  const ctx = new Context()
  let title = 'First', resolve!: (value: Response) => void
  const pending = new Promise<Response>((done) => { resolve = done })
  const request = vi.fn().mockImplementationOnce(() => pending).mockResolvedValue(new Response(null, { status: 200 }))
  ctx.provide('workspaceRegistry', { list: () => [{ id: 'work', path: '/work', title, sessionIds: ['session'],
    createdAt: '2026-10-30T00:00:00.000Z', updatedAt: '2026-10-30T00:00:00.000Z' }] } as never)
  await ctx.plugin(() => {}).await()
  try {
    publishWorkspaceCatalog(ctx, { identity: { generation: 1 }, request }, 1000)
    expect(request).toHaveBeenCalledOnce()
    title = 'Second'; ctx.emit('workspace/catalog-changed')
    title = 'Latest'; ctx.emit('workspace/catalog-changed')
    expect(request).toHaveBeenCalledOnce()
    resolve(new Response(null, { status: 200 }))
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(2) })
    const [path, init] = request.mock.calls[1] as [string, RequestInit]
    expect(path).toBe('/internal/runtime/workspace/catalog')
    expect(JSON.parse(init.body as string)).toEqual({ revision: 2, items: [{ workspaceId: 'work', path: '/work', title: 'Latest',
      sessionIds: ['session'], createdAt: '2026-10-30T00:00:00.000Z', updatedAt: '2026-10-30T00:00:00.000Z' }] })
  } finally { await ctx.fiber.dispose() }
})

it('aborts and settles an in-flight publication before disposing the registry scope', async () => {
  const ctx = new Context()
  let signal: AbortSignal | undefined
  ctx.provide('workspaceRegistry', { list: () => [] } as never)
  await ctx.plugin(() => {}).await()
  const request = vi.fn((_path: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    signal = init.signal ?? undefined
    signal!.addEventListener('abort', () => { reject(signal!.reason as Error) }, { once: true })
  }))
  publishWorkspaceCatalog(ctx, { identity: { generation: 1 }, request }, 1000)
  await ctx.fiber.dispose()
  expect(signal?.aborted).toBe(true)
  expect(request).toHaveBeenCalledOnce()
})

it('keeps publication revisions newer than the accepted catalog after registry scope remount', async () => {
  const ctx = new Context()
  let title = 'First', accepted = { revision: 0, title: '' }
  const revisions: number[] = []
  ctx.provide('workspaceRegistry', { list: () => [{ id: 'work', path: '/work', title, sessionIds: [],
    createdAt: '2026-10-30T00:00:00.000Z', updatedAt: '2026-10-30T00:00:00.000Z' }] } as never)
  const request = vi.fn(async (_path: string, init: RequestInit) => {
    const value = JSON.parse(init.body as string) as { revision: number; items: { title: string }[] }
    revisions.push(value.revision)
    if (value.revision > accepted.revision) accepted = { revision: value.revision, title: value.items[0]!.title }
    return new Response(null, { status: 200 })
  })
  const runtime = { identity: { generation: 1 }, request }
  const mount = () => ctx.inject(['workspaceRegistry'], (scope) => { publishWorkspaceCatalog(scope, runtime, 1000) })
  try {
    const first = mount()
    await first.await()
    title = 'Before remount'
    ctx.emit('workspace/catalog-changed')
    await vi.waitFor(() => { expect(accepted.title).toBe('Before remount') })
    await first.dispose()
    title = 'After remount'
    const replacement = mount()
    await replacement.await()
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(3) })
    expect(revisions).toEqual([1, 2, 3])
    expect(accepted.title).toBe('After remount')
  } finally { await ctx.fiber.dispose() }
})

it('gives a replacement transport a newer revision than an abandoned old publication', async () => {
  const ctx = new Context()
  let title = 'Old', accepted = { revision: 0, title: '' }
  const late = Promise.withResolvers<undefined>()
  const settled = Promise.withResolvers<undefined>()
  const commit = (value: { revision: number; items: { title: string }[] }): void => {
    if (value.revision > accepted.revision) accepted = { revision: value.revision, title: value.items[0]!.title }
  }
  ctx.provide('workspaceRegistry', { list: () => [{ id: 'work', path: '/work', title, sessionIds: [],
    createdAt: '2026-10-30T00:00:00.000Z', updatedAt: '2026-10-30T00:00:00.000Z' }] } as never)
  let oldCommit: Promise<void> | undefined
  const oldRequest = vi.fn((_path: string, init: RequestInit) => {
    const value = JSON.parse(init.body as string) as { revision: number; items: { title: string }[] }
    oldCommit = late.promise.then(() => { commit(value) })
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => { reject(init.signal!.reason as Error) }, { once: true })
    })
  })
  const replacementRequest = vi.fn(async (_path: string, init: RequestInit) => {
    commit(JSON.parse(init.body as string) as { revision: number; items: { title: string }[] })
    settled.resolve(undefined)
    return new Response(null, { status: 200 })
  })
  try {
    const first = ctx.inject(['workspaceRegistry'], (scope) => { publishWorkspaceCatalog(scope, { identity: { generation: 1 }, request: oldRequest }, 1000) })
    await first.await()
    expect(oldRequest).toHaveBeenCalledOnce()
    await first.dispose()
    title = 'Current'
    const replacement = ctx.inject(['workspaceRegistry'], (scope) => {
      publishWorkspaceCatalog(scope, { identity: { generation: 1 }, request: replacementRequest }, 1000)
    })
    await replacement.await()
    await settled.promise
    expect(accepted).toEqual({ revision: 2, title: 'Current' })
    late.resolve(undefined)
    await oldCommit
    expect(accepted).toEqual({ revision: 2, title: 'Current' })
  } finally {
    late.resolve(undefined)
    await oldCommit
    await ctx.fiber.dispose()
  }
})

it('stops publication at the safe-integer limit without wrapping its ordering', async () => {
  const ctx = new Context(), request = vi.fn(async () => new Response(null, { status: 200 }))
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  ctx.provide('workspaceRegistry', { list: () => [] } as never)
  try {
    publishWorkspaceCatalog(ctx, { identity: { generation: 1 }, request }, 1000)
    await vi.waitFor(() => { expect(request).toHaveBeenCalledOnce() })
    ctx[Context.root].get('gatewayWorkspaceCatalogRevision')!.value = Number.MAX_SAFE_INTEGER
    ctx.emit('workspace/catalog-changed')
    await vi.waitFor(() => { expect(error).toHaveBeenCalledWith(expect.any(String), expect.any(RangeError)) })
    expect(request).toHaveBeenCalledOnce()
    expect(ctx[Context.root].get('gatewayWorkspaceCatalogRevision')!.value).toBe(Number.MAX_SAFE_INTEGER)
  } finally {
    await ctx.fiber.dispose()
    error.mockRestore()
  }
})

it('keeps publication ordering independent between application roots', async () => {
  const roots = [new Context(), new Context()]
  const revisions: number[] = []
  try {
    for (const ctx of roots) {
      ctx.provide('workspaceRegistry', { list: () => [] } as never)
      publishWorkspaceCatalog(ctx, { identity: { generation: 1 }, request: async (_path: string, init: RequestInit) => {
        revisions.push((JSON.parse(init.body as string) as { revision: number }).revision)
        return new Response(null, { status: 200 })
      } }, 1000)
    }
    expect(revisions).toEqual([1, 1])
    expect(roots[0]!.get('gatewayWorkspaceCatalogRevision')).not.toBe(roots[1]!.get('gatewayWorkspaceCatalogRevision'))
  } finally { await Promise.all(roots.map(ctx => ctx.fiber.dispose())) }
})

it('retries pending metadata after a refused publication with a newer revision', async () => {
  const ctx = new Context(), first = Promise.withResolvers<Response>()
  let title = 'Old'
  const request = vi.fn().mockImplementationOnce(() => first.promise).mockResolvedValue(new Response(null, { status: 200 }))
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  ctx.provide('workspaceRegistry', { list: () => [{ id: 'work', path: '/work', title, sessionIds: [],
    createdAt: '2026-10-30T00:00:00.000Z', updatedAt: '2026-10-30T00:00:00.000Z' }] } as never)
  try {
    publishWorkspaceCatalog(ctx, { identity: { generation: 1 }, request }, 1000)
    title = 'Latest'
    ctx.emit('workspace/catalog-changed')
    first.resolve(new Response(null, { status: 503 }))
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(2) })
    const init = request.mock.calls[1]![1] as RequestInit
    expect(JSON.parse(init.body as string)).toMatchObject({ revision: 2, items: [{ title: 'Latest' }] })
    expect(error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: 'Workspace catalog publication returned HTTP 503' }))
  } finally {
    first.resolve(new Response(null, { status: 503 }))
    await ctx.fiber.dispose()
    error.mockRestore()
  }
})

it('does not reopen publication when abort cleanup changes the registry', async () => {
  const ctx = new Context()
  ctx.provide('workspaceRegistry', { list: () => [] } as never)
  const request = vi.fn((_path: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => {
      ctx.emit('workspace/catalog-changed')
      reject(init.signal!.reason as Error)
    }, { once: true })
  }))
  publishWorkspaceCatalog(ctx, { identity: { generation: 1 }, request }, 1000)
  await ctx.fiber.dispose()
  expect(request).toHaveBeenCalledOnce()
})

it('publishes sustained Session changes within the configured coalescing interval', async () => {
  const ctx = new Context()
  ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
  const request = vi.fn(async () => new Response(null))
  let first: Promise<void> | undefined
  try {
    vi.useFakeTimers()
    publishWorkspaceCatalog(ctx, { identity: { generation: 1 }, request }, 1000, async () => [], 100)
    await vi.advanceTimersByTimeAsync(0)
    const change = (): void => { ctx.emit('session/event', {} as never, { type: 'user/message' } as never) }
    change()
    await vi.advanceTimersByTimeAsync(80)
    change()
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(20)
    expect(request).toHaveBeenCalledTimes(2)
    change()
    first = ctx.fiber.dispose()
    await vi.advanceTimersByTimeAsync(100)
    expect(request).toHaveBeenCalledTimes(2)
  } finally { vi.useRealTimers(); await (first ?? ctx.fiber.dispose()) }
})

interface CatalogRequest {
  revision: number
  base?: string
  kind?: string
  items?: unknown
  conversations?: unknown
}

function publicationBody(init: RequestInit): CatalogRequest {
  return JSON.parse(init.body as string) as CatalogRequest
}

function acknowledgment(generation: number, revision: number, store: string): string {
  return `v1:${generation}:${revision}:${store}:${'f'.repeat(64)}`
}

it('uses only the current personal receiver’s committed revision and rebuilds when that receiver loses its baseline', async () => {
  const ctx = new Context()
  const rows = Array.from({ length: 100 }, (_, i) => ({
    sessionId: SessionId(`session-${i}`), cwd: '/work', updatedAt: 10, blank: false, running: false, projections: { asOfSeq: 1, values: { title: `Original ${i}` } },
  }))
  const store = `node:${'a'.repeat(64)}`
  const sent: CatalogRequest[] = []
  let arrived = Promise.withResolvers<undefined>(), loseBaseline = false
  ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
  try {
    await ctx.plugin(() => {}).await()
    const runtime = { identity: { generation: 4, kind: 'user' }, request: async (_path: string, init: RequestInit) => {
      const publication = publicationBody(init)
      sent.push(publication)
      if (loseBaseline && publication.kind === 'delta-v1') {
        loseBaseline = false
        return new Response(null, { status: 409 })
      }
      arrived.resolve(undefined)
      return new Response(null, { headers: { 'x-dsh-workspace-catalog-base': acknowledgment(4, publication.revision, store) } })
    } }
    publishWorkspaceCatalog(ctx, runtime, 1000, async () => rows, 0)
    await arrived.promise
    expect(sent[0]!.revision).toBe(1)
    expect(sent[0]!.conversations).toHaveLength(100)
    arrived = Promise.withResolvers<undefined>()
    rows[17]!.projections.values.title = 'Selected title'
    ctx.emit('session/event', {} as never, { type: 'session/title' } as never)
    await arrived.promise
    expect(sent[1]).toMatchObject({ kind: 'delta-v1', revision: 2, base: acknowledgment(4, 1, store) })
    expect(sent[1]!.conversations).toEqual({ put: [{ sessionId: 'session-17', cwd: '/work', updatedAt: 10, blank: false, title: 'Selected title' }] })
    expect(Buffer.byteLength(JSON.stringify(sent[1]))).toBeLessThan(Buffer.byteLength(JSON.stringify(sent[0])) / 12)
    arrived = Promise.withResolvers<undefined>()
    loseBaseline = true
    rows[17]!.projections.values.title = 'Reconnected'
    ctx.emit('session/event', {} as never, { type: 'session/title' } as never)
    await arrived.promise
    expect(sent[2]).toMatchObject({ kind: 'delta-v1', revision: 3 })
    expect(sent[3]!.revision).toBe(4)
    expect(sent[3]!.conversations).toHaveLength(100)
    expect((sent[3]!.conversations as unknown[])[17]).toMatchObject({ sessionId: 'session-17', title: 'Reconnected' })
  } finally { await ctx.fiber.dispose() }
})

it('rebuilds the latest personal rows after a lost acknowledgment and a temporary outage, then stops retrying after withdrawal', async () => {
  const ctx = new Context()
  ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
  let title = 'Original'
  const sent: CatalogRequest[] = []
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await ctx.plugin(() => {}).await()
    vi.useFakeTimers()
    const runtime = { identity: { kind: 'user', generation: 9 }, request: async (_path: string, init: RequestInit) => {
      const body = publicationBody(init)
      sent.push(body)
      if (sent.length === 2) throw new Error('acknowledgment lost')
      if (sent.length === 3) return new Response(null, { status: 503 })
      if (sent.length === 5) return new Response(null, { status: 403 })
      return new Response(null, { headers: { 'x-dsh-workspace-catalog-base': acknowledgment(9, body.revision, 'control:123') } })
    } }
    publishWorkspaceCatalog(ctx, runtime, 500, async () => Array.from({ length: 30 }, (_, i) => ({
      sessionId: SessionId(`mine-${i}`), updatedAt: 5, blank: false, running: false, projections: { asOfSeq: 1, values: { title: i === 0 ? title : 'Stable' } },
    })), 0)
    await vi.advanceTimersByTimeAsync(0)
    title = 'Changed'
    ctx.emit('session/event', {} as never, { type: 'session/title' } as never)
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.map(x => x.kind ?? 'full')).toEqual(['full', 'delta-v1', 'full'])
    title = 'Latest while offline'
    await vi.advanceTimersByTimeAsync(500)
    expect(sent[3]!.revision).toBe(4)
    expect((sent[3]!.conversations as unknown[])[0]).toMatchObject({ title })
    title = 'After withdrawal'
    ctx.emit('session/event', {} as never, { type: 'session/title' } as never)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(sent.map(x => x.kind ?? 'full')).toEqual(['full', 'delta-v1', 'full', 'full', 'delta-v1'])
  } finally { vi.useRealTimers(); await ctx.fiber.dispose(); log.mockRestore() }
})

it.each([null, acknowledgment(5, 1, 'control:123'), acknowledgment(4, 18, 'control:123'), 'unknown'])(
  'keeps full personal publications when the receiver gives an unusable head %s', async (head) => {
    const ctx = new Context()
    ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
    const sent: CatalogRequest[] = []
    let arrived = Promise.withResolvers<undefined>()
    try {
      await ctx.plugin(() => {}).await()
      const runtime = { identity: { generation: 4 }, request: async (_path: string, init: RequestInit) => {
        sent.push(publicationBody(init))
        arrived.resolve(undefined)
        return new Response(null, { headers: head === null ? {} : { 'x-dsh-workspace-catalog-base': head } })
      } }
      publishWorkspaceCatalog(ctx, runtime, 1000, async () => [], 0)
      await arrived.promise
      arrived = Promise.withResolvers<undefined>()
      ctx.emit('workspace/catalog-changed')
      await arrived.promise
      expect(sent).toEqual([{ revision: 1, items: [], conversations: [] }, { revision: 2, items: [], conversations: [] }])
    } finally { await ctx.fiber.dispose() }
  },
)

it('sends duplicate identities as complete publications and rechecks an unchanged directory after receiver replacement', async () => {
  const ctx = new Context()
  const rows = Array.from({ length: 80 }, (_, i) => ({ sessionId: SessionId(`s-${i}`), updatedAt: 1, blank: false, running: false }))
  const stamp = '2026-11-29T00:00:00.000Z'
  const work = { id: 'work', path: '/root', title: 'work', sessionIds: [], createdAt: stamp, updatedAt: stamp }
  let items = [work], conversations = rows, reply = 200
  const sent: CatalogRequest[] = []
  let arrived = Promise.withResolvers<undefined>()
  ctx.provide('workspaceRegistry', { list: () => items, archivedSessionIds: [] } as never)
  try {
    await ctx.plugin(() => {}).await()
    const request = async (_path: string, init: RequestInit) => {
      const data = publicationBody(init)
      sent.push(data)
      if (reply !== 200) {
        const status = reply
        reply = 200
        return new Response(null, { status })
      }
      arrived.resolve(undefined)
      return new Response(null, { headers: { 'x-dsh-workspace-catalog-base': acknowledgment(4, data.revision, 'control:1') } })
    }
    const changed = async () => {
      arrived = Promise.withResolvers<undefined>()
      ctx.emit('workspace/catalog-changed')
      await arrived.promise
    }
    publishWorkspaceCatalog(ctx, { identity: { generation: 4 }, request },
      1000, async () => conversations, 0)
    await arrived.promise
    reply = 409
    await changed()
    expect(sent.slice(1).map(x => x.kind ?? 'full')).toEqual(['delta-v1', 'full'])
    expect(sent[1]).not.toHaveProperty('conversations')
    reply = 413
    conversations = rows.map((row, i) => i === 2 ? { ...row, updatedAt: 7 } : row)
    await changed()
    expect(sent.slice(3).map(x => x.kind ?? 'full')).toEqual(['delta-v1', 'full'])
    conversations = []
    await changed()
    expect(sent.at(-1)?.items).toHaveLength(1)
    expect(sent.at(-1)?.conversations).toEqual([])
    expect(sent.at(-1)).not.toHaveProperty('kind')
    conversations = rows
    await changed()
    items = [work, work]
    await changed()
    expect(sent.at(-1)?.items).toHaveLength(2)
    expect(sent.at(-1)).not.toHaveProperty('kind')
    items = [work]
    await changed()
    expect(sent.at(-1)).not.toHaveProperty('kind')
    conversations = [...rows, rows[0]!]
    await changed()
    expect(sent.at(-1)?.conversations).toHaveLength(81)
    expect(sent.at(-1)).not.toHaveProperty('kind')
  } finally { await ctx.fiber.dispose() }
})
