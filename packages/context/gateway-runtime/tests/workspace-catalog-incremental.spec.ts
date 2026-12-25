/** Keyed personal directory reads, authoritative ordering and recovery at the Runtime transport. @module */
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { SessionSummary } from '@deepseek-ai/dsh-host-apiproxy/api'
import { expect, it, vi } from 'vitest'
import { publishWorkspaceCatalog } from '../src/workspace-catalog.ts'

const stamp = '2026-11-28T00:00:00.000Z'
const work = { id: WorkspaceId('alpha'), title: 'Alpha', path: '/alpha', sessionIds: [SessionId('first')], createdAt: stamp, updatedAt: stamp }
const summary = (sessionId: string, updatedAt: number, title = sessionId): SessionSummary => ({
  sessionId: SessionId(sessionId), updatedAt, blank: false, running: false, projections: { asOfSeq: 1, values: { title } },
})

function fixture(debounceMs = 0) {
  const ctx = new Context()
  const rows = [summary('first', 10), summary('two', 9), summary('three', 8)]
  let order = rows.map(row => row.sessionId)
  let workspaces = [work], archived: SessionId[] = []
  const list = vi.fn(() => workspaces)
  const get = vi.fn((id: string) => workspaces.find(row => row.id === id))
  ctx.provide('workspaceRegistry', { list, get, get archivedSessionIds() { return archived }, archiveSnapshot: () => ({ archivedSessionIds: archived, revision: 0 }) } as never)
  let change: readonly SessionId[] = [], removed: readonly SessionId[] = [], full = false
  const readCurrent = async (ids?: readonly SessionId[]) => {
    const changes = new Set([...(ids ?? []), ...change])
    const all = ids === undefined || full
    const result = { kind: all ? 'full' as const : 'changes' as const,
      items: all ? rows.slice() : rows.filter(row => changes.has(row.sessionId)), removed, order }
    change = []; removed = []; full = false
    return result
  }
  const reader = { read: vi.fn(readCurrent), dispose: vi.fn() }
  const bodies: Array<{ revision: number; kind?: string; items?: unknown; conversations?: unknown }> = []
  let status = 200
  const request = vi.fn(async (_path: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as typeof bodies[number]
    bodies.push(body)
    const code = status
    status = 200
    return new Response(null, { status: code, headers: {
      'x-dsh-workspace-catalog-base': `v1:4:${body.revision}:control:9:${'c'.repeat(64)}`,
    } })
  })
  const mount = async () => {
    await ctx.plugin(() => {}).await()
    publishWorkspaceCatalog(ctx, { request, identity: { generation: 4 } }, 1_000, reader, debounceMs)
    await wait(1)
  }
  const wait = (count: number) => vi.waitFor(() => { expect(bodies.length).toBe(count) }, { interval: 1 })
  return { ctx, rows, bodies, get, list, request, reader, readCurrent, mount, wait, setOrder: (ids: SessionId[]) => { order = ids },
    setWork: (items: typeof workspaces) => { workspaces = items }, setArchive: (ids: SessionId[]) => { archived = ids },
    external(ids: SessionId[], missing: SessionId[]) { change = ids; removed = missing },
    forceFull() { full = true }, refuse() { status = 409 } }
}

it('reads and transmits one announced title while preserving a receiver check for identical metadata', async () => {
  const f = fixture()
  try {
    await f.mount()
    const id = f.rows[1]!.sessionId
    f.rows[1] = { ...summary(id, 9, '一条新标题'), sshTarget: 7 }
    f.ctx.emit('session/event', { id } as never, { type: 'session/title' } as never)
    await f.wait(2)
    expect(f.reader.read.mock.calls.map(([ids]) => ids)).toEqual([undefined, [id]])
    expect(f.list).toHaveBeenCalledOnce()
    expect(f.get).not.toHaveBeenCalled()
    expect(f.bodies[1]?.conversations).toEqual({ put: [{ sessionId: id, updatedAt: 9, blank: false, sshTarget: 7, title: '一条新标题' }] })
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await f.wait(3)
    expect(f.reader.read.mock.calls[2]![0]).toEqual([])
    expect(f.bodies[2]).toMatchObject({ kind: 'delta-v1', revision: 3 })
    expect(f.bodies[2]).not.toHaveProperty('conversations')
  } finally { await f.ctx.fiber.dispose() }
  expect(f.reader.dispose).toHaveBeenCalledOnce()
})

it('merges externally discovered inserts and deletes and preserves the Host’s stable tie order', async () => {
  const f = fixture()
  try {
    await f.mount()
    const first = f.rows[0]!, tied = summary('later', first.updatedAt)
    const gone = f.rows[2]!.sessionId
    f.rows.splice(2, 1)
    f.rows.unshift(tied)
    f.setOrder(f.rows.map(x => x.sessionId))
    f.external([tied.sessionId], [gone])
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await f.wait(2)
    expect(f.bodies[1]?.conversations).toEqual({ put: [{ sessionId: tied.sessionId, updatedAt: 10, blank: false, title: 'later' }],
      drop: [gone], first: [tied.sessionId] })
    expect(f.list).toHaveBeenCalledOnce()
  } finally { await f.ctx.fiber.dispose() }
})

it('reads only the named Workspace row, refreshes registry order on demand and removes or restores an archived root', async () => {
  const f = fixture()
  try {
    await f.mount()
    f.setWork([{ ...work, title: 'Changed', sessionIds: [SessionId('two')] }])
    f.ctx.emit('workspace/catalog-changed', { kind: 'workspace', workspaceId: work.id })
    await f.wait(2)
    expect(f.get).toHaveBeenCalledExactlyOnceWith(work.id)
    expect(f.list).toHaveBeenCalledOnce()
    expect(f.bodies[1]?.items).toMatchObject({ put: [{ workspaceId: work.id, title: 'Changed', sessionIds: ['two'] }] })
    expect(f.bodies[1]).not.toHaveProperty('conversations')
    const other = { ...work, id: WorkspaceId('beta') }
    f.setWork([other])
    f.ctx.emit('workspace/catalog-changed', { kind: 'order' })
    await f.wait(3)
    expect(f.list).toHaveBeenCalledTimes(2)
    expect(f.bodies[2]?.items).toMatchObject({ drop: [work.id], put: [{ workspaceId: other.id }] })

    const root = f.rows[0]!.sessionId
    f.setArchive([root])
    f.ctx.emit('workspace/archive-changed', { revision: 1, archivedSessionIds: [root] }, root)
    await f.wait(4)
    expect(f.bodies[3]?.conversations).toEqual({ drop: [root] })
    f.setArchive([])
    f.ctx.emit('workspace/archive-changed', { revision: 2, archivedSessionIds: [] }, root)
    await f.wait(5)
    expect(f.bodies[4]?.conversations).toMatchObject({ put: [{ sessionId: root }], first: [root] })
    expect(f.reader.read.mock.calls.map(([ids]) => ids)).toEqual([undefined, [], [], [root], [root]])
    expect(f.list).toHaveBeenCalledTimes(2)

    f.ctx.emit('workspace/catalog-changed')
    await f.wait(6)
    expect(f.reader.read.mock.calls.at(-1)![0]).toBeUndefined()
    expect(f.list).toHaveBeenCalledTimes(3)
  } finally { await f.ctx.fiber.dispose() }
})

it('honors a full authority refresh, snapshots after a refused head, and rechecks disposal against retained cold rows', async () => {
  const f = fixture()
  try {
    await f.mount()
    const first = f.rows[0]!.sessionId, cold = f.rows[1]!.sessionId
    f.rows[1] = summary(cold, 9, 'Persisted title')
    f.ctx.emit('session/disposed', { id: cold } as never)
    await f.wait(2)
    expect(f.bodies[1]?.conversations).toMatchObject({ put: [{ sessionId: cold, title: 'Persisted title' }] })
    f.rows[0] = { ...f.rows[0]!, parentSessionId: cold }
    f.rows[2] = { ...f.rows[2]!, origin: 'subagent' }
    f.forceFull()
    f.ctx.emit('session/event', { id: cold } as never, { type: 'session/title' } as never)
    await f.wait(3)
    const afterAuthority = f.bodies[2]!
    const kept = [
      { sessionId: first, updatedAt: 10, blank: false, title: 'first' },
      { sessionId: cold, updatedAt: 9, blank: false, title: 'Persisted title' },
    ]
    if (afterAuthority.kind === undefined) expect(afterAuthority.conversations).toEqual(kept)
    else expect(afterAuthority.conversations).toEqual({ drop: [f.rows[2].sessionId] })
    f.refuse()
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await f.wait(5)
    expect(f.bodies[4]).not.toHaveProperty('kind')
    expect(f.bodies[4]!.conversations).toEqual(kept)
    expect(f.reader.read.mock.calls.at(-1)![0]).toBeUndefined()
  } finally { await f.ctx.fiber.dispose() }
})

it('queues each changed Session during a delayed lookup and cancels a replacement scope before publication', async () => {
  const f = fixture(), entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  try {
    await f.mount()
    const first = f.rows[0]!.sessionId, second = f.rows[1]!.sessionId
    f.reader.read.mockImplementationOnce(async (ids) => {
      entered.resolve(undefined)
      await release.promise
      return f.readCurrent(ids)
    })
    f.rows[0] = summary(first, 10, 'First change')
    f.ctx.emit('session/event', { id: first } as never, { type: 'session/title' } as never)
    await entered.promise
    f.rows[1] = summary(second, 9, 'Queued change')
    f.ctx.emit('session/event', { id: second } as never, { type: 'session/title' } as never)
    f.ctx.emit('session/event', { id: second } as never, { type: 'turn/end' } as never)
    release.resolve(undefined)
    await f.wait(3)
    expect(f.reader.read.mock.calls.map(([ids]) => ids)).toEqual([undefined, [first], [second]])
    expect(f.bodies[1]?.conversations).toMatchObject({ put: [{ sessionId: first, title: 'First change' }] })
    expect(f.bodies[2]?.conversations).toMatchObject({ put: [{ sessionId: second, title: 'Queued change' }] })
    const stopping = Promise.withResolvers<undefined>(), finished = Promise.withResolvers<undefined>()
    f.reader.read.mockImplementationOnce(async (ids) => { stopping.resolve(undefined); await finished.promise; return f.readCurrent(ids) })
    f.reader.dispose.mockImplementationOnce(() => { finished.resolve(undefined) })
    f.ctx.emit('session/created', { id: first } as never)
    await stopping.promise
    await f.ctx.fiber.dispose()
    expect(f.bodies).toHaveLength(3)
    expect(f.reader.dispose).toHaveBeenCalledOnce()
  } finally { release.resolve(undefined); await f.ctx.fiber.dispose() }
})

it.each(['base mismatch', 'disconnected'])('abandons a pending full rebuild after %s when the replacement publisher advances', async (failure) => {
  const f = fixture(), entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  try {
    await f.mount()
    f.reader.read.mockImplementationOnce(f.readCurrent).mockImplementationOnce(async (ids) => {
      entered.resolve(undefined)
      await release.promise
      return f.readCurrent(ids)
    })
    if (failure === 'base mismatch') f.refuse()
    else f.request.mockRejectedValueOnce(new Error('disconnected'))
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await entered.promise
    const accepted: number[] = []
    publishWorkspaceCatalog(f.ctx, { identity: { generation: 4 }, request: async (_path: string, init: RequestInit) => {
      const data = JSON.parse(init.body as string) as { revision: number }
      accepted.push(data.revision)
      return new Response(null)
    } }, 1_000)
    expect(accepted).toEqual([3])
    release.resolve(undefined)
    await new Promise<undefined>((resolve) => { setImmediate(() => { resolve(undefined) }) })
    expect(f.bodies.map(body => body.revision)).toEqual(failure === 'base mismatch' ? [1, 2] : [1])
  } finally { release.resolve(undefined); await f.ctx.fiber.dispose() }
})

it('requires a fresh authority baseline after a source lookup fails', async () => {
  const f = fixture(), log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await f.mount()
    f.reader.read.mockRejectedValueOnce(new Error('unavailable source'))
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await vi.waitFor(() => { expect(log).toHaveBeenCalledOnce() }, { interval: 1 })
    expect(f.bodies).toHaveLength(1)
    f.rows.length = 0
    f.setOrder([])
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await f.wait(2)
    expect(f.reader.read.mock.calls.map(([ids]) => ids)).toEqual([undefined, [], undefined])
    expect(f.bodies[1]).toMatchObject({ revision: 2, conversations: [] })
    expect(f.bodies[1]).not.toHaveProperty('kind')
  } finally { await f.ctx.fiber.dispose(); log.mockRestore() }
})

it('reconciles archive membership after multiple changes arrive under a single catalog notification', async () => {
  const f = fixture()
  try {
    await f.mount()
    const first = f.rows[0]!.sessionId, third = f.rows[2]!.sessionId
    f.setArchive([first, third])
    f.ctx.emit('workspace/archive-changed', { revision: 2, archivedSessionIds: [first, third] }, third)
    await f.wait(2)
    expect(new Set(f.reader.read.mock.calls.at(-1)![0])).toEqual(new Set([first, third]))
    expect(f.bodies[1]?.conversations).toEqual({ drop: [first, third] })
    f.setArchive([])
    f.ctx.emit('workspace/archive-changed', { revision: 4, archivedSessionIds: [] }, first)
    await f.wait(3)
    expect(new Set(f.reader.read.mock.calls.at(-1)![0])).toEqual(new Set([first, third]))
    expect(f.bodies[2]?.conversations).toMatchObject({ put: [{ sessionId: first }, { sessionId: third }], first: [first] })
    expect(f.list).toHaveBeenCalledOnce()
  } finally { await f.ctx.fiber.dispose() }
})

it('retries a temporary source change with a full observation and stops after a permission refusal', async () => {
  const f = fixture(), log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await f.mount()
    vi.useFakeTimers()
    f.reader.read.mockRejectedValueOnce(Object.assign(new Error('projection registry changed'), { code: 'dependency' }))
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await vi.advanceTimersByTimeAsync(999)
    expect(f.bodies).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.reader.read.mock.calls.map(([ids]) => ids)).toEqual([undefined, [], undefined])
    expect(f.bodies[1]).not.toHaveProperty('kind')
    f.reader.read.mockRejectedValueOnce(Object.assign(new Error('membership withdrawn'), { code: 'forbidden' }))
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(f.reader.read.mock.calls.map(([ids]) => ids)).toEqual([undefined, [], undefined, []])
    expect(f.bodies).toHaveLength(2)
  } finally { vi.useRealTimers(); await f.ctx.fiber.dispose(); log.mockRestore() }
})

it('rebuilds on missing, newly observed or duplicate Workspace keys and keeps matching Workspace notifications sparse', async () => {
  const f = fixture()
  try {
    await f.mount()
    f.setWork([])
    f.ctx.emit('workspace/catalog-changed', { kind: 'workspace', workspaceId: work.id })
    await f.wait(2)
    expect(f.bodies[1]).toMatchObject({ items: [] })
    expect(f.bodies[1]).not.toHaveProperty('kind')
    const other = { ...work, id: WorkspaceId('new') }
    f.setWork([other])
    f.ctx.emit('workspace/catalog-changed', { kind: 'workspace', workspaceId: other.id })
    await f.wait(3)
    expect(f.bodies[2]).toMatchObject({ items: [{ workspaceId: other.id }] })
    f.ctx.emit('workspace/catalog-changed', { kind: 'workspace', workspaceId: other.id })
    await f.wait(4)
    expect(f.bodies[3]).not.toHaveProperty('items')
    f.ctx.emit('workspace/catalog-changed', { kind: 'order' })
    await f.wait(5)
    expect(f.bodies[4]).not.toHaveProperty('items')
    f.setWork([other, other])
    f.ctx.emit('workspace/catalog-changed', { kind: 'order' })
    await f.wait(6)
    expect(f.bodies[5]?.items).toHaveLength(2)
    expect(f.bodies[5]).not.toHaveProperty('kind')
    expect(f.reader.read.mock.calls.at(-1)![0]).toBeUndefined()
  } finally { await f.ctx.fiber.dispose() }
})

it('publishes duplicate Session identities in full and uses exact body size after a large removal', async () => {
  const f = fixture()
  try {
    for (let n = 0; n < 60; n++) f.rows.push(summary(`personal-history-${n}`, n + 25))
    f.setOrder(f.rows.map(row => row.sessionId))
    await f.mount()
    f.rows.push(f.rows[0]!)
    f.setOrder(f.rows.map(row => row.sessionId))
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await f.wait(2)
    expect(f.bodies[1]).not.toHaveProperty('kind')
    expect(f.bodies[1]?.conversations).toHaveLength(64)
    f.rows.pop()
    const before = f.rows.map(row => row.sessionId)
    f.setOrder(before)
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await f.wait(3)
    expect(f.bodies[2]?.conversations).toHaveLength(63)
    const reads = f.reader.read.mock.calls.length
    f.rows.length = 0
    f.setOrder([])
    f.external([], before)
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await f.wait(4)
    expect(f.bodies[3]).toMatchObject({ conversations: [] })
    expect(f.bodies[3]).not.toHaveProperty('kind')
    expect(f.reader.read.mock.calls.slice(reads).map(([ids]) => ids)).toEqual([[]])
  } finally { await f.ctx.fiber.dispose() }
})

it('refreshes a header-only archive event and rechecks membership still present at the next revision', async () => {
  const f = fixture()
  try {
    await f.mount()
    const first = f.rows[0]!.sessionId, next = f.rows[1]!.sessionId
    f.setArchive([first])
    f.ctx.emit('workspace/archive-changed', { revision: 1, archivedSessionIds: [first] })
    await f.wait(2)
    expect(f.reader.read.mock.calls.at(-1)![0]).toBeUndefined()
    f.setArchive([first, next])
    f.ctx.emit('workspace/archive-changed', { revision: 2, archivedSessionIds: [first, next] }, next)
    await f.wait(3)
    expect(f.reader.read.mock.calls.at(-1)![0]).toEqual([next])
    expect(f.bodies[2]?.conversations).toEqual({ drop: [next] })
  } finally { await f.ctx.fiber.dispose() }
})

it.each(['source lookup', 'network response'])('discards a stale %s while its replacement owns the newer revision', async (stage) => {
  const f = fixture(), entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await f.mount()
    if (stage === 'source lookup') f.reader.read.mockImplementationOnce(async (ids) => {
      entered.resolve(undefined)
      await release.promise
      return f.readCurrent(ids)
    })
    else f.request.mockImplementationOnce(async () => {
      entered.resolve(undefined)
      await release.promise
      throw new Error('stale connection')
    })
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await entered.promise
    let accepted = 0
    publishWorkspaceCatalog(f.ctx, { identity: { generation: 4 }, request: (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { revision: number }
      accepted = body.revision
      return Promise.resolve(new Response(null))
    } }, 1000)
    expect(accepted).toBe(stage === 'source lookup' ? 2 : 3)
    release.resolve(undefined)
    await new Promise<undefined>((resolve) => { setImmediate(() => { resolve(undefined) }) })
    expect(f.bodies).toHaveLength(1)
    if (stage === 'network response') expect(log).toHaveBeenCalledOnce()
  } finally { release.resolve(undefined); await f.ctx.fiber.dispose(); log.mockRestore() }
})

it('retries a disconnected full request once the source and receiver return', async () => {
  const f = fixture(), log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await f.mount()
    vi.useFakeTimers()
    f.request.mockRejectedValueOnce(new Error('connection lost')).mockRejectedValueOnce(new Error('still disconnected'))
    f.ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
    await vi.advanceTimersByTimeAsync(999)
    expect(f.bodies).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.bodies[1]?.conversations).toHaveLength(3)
    expect(f.bodies[1]).not.toHaveProperty('kind')
    expect(f.reader.read.mock.calls.map(([ids]) => ids)).toEqual([undefined, [], undefined, undefined])
  } finally { vi.useRealTimers(); await f.ctx.fiber.dispose(); log.mockRestore() }
})

it('reconciles an unscoped registry reorder and ignores changes to excluded descendants', async () => {
  const f = fixture(), other = { ...work, id: WorkspaceId('second-workspace') }
  try {
    const child = f.rows[2]!.sessionId
    f.rows[2] = { ...f.rows[2]!, parentSessionId: f.rows[0]!.sessionId, origin: 'subagent' }
    f.setWork([work, other])
    await f.mount()
    f.setWork([{ ...other, title: 'Updated order' }, work])
    f.ctx.emit('workspace/catalog-changed')
    await f.wait(2)
    expect(f.bodies[1]?.items).toMatchObject({ first: [other.id], put: [{ workspaceId: other.id, title: 'Updated order' }] })
    const stable = f.rows[1]!.sessionId
    f.ctx.emit('session/event', { id: stable } as never, { type: 'turn/start' } as never)
    f.rows.pop()
    f.setOrder(f.rows.map(row => row.sessionId))
    f.external([], [child])
    f.ctx.emit('session/event', { id: stable } as never, { type: 'turn/end' } as never)
    await f.wait(3)
    expect(f.bodies[2]).not.toHaveProperty('conversations')
    expect(f.reader.read.mock.calls.map(([ids]) => ids)).toEqual([undefined, undefined, [stable]])
  } finally { await f.ctx.fiber.dispose() }
})

it('ignores a previously captured Session callback delivered after its publisher has been disposed', async () => {
  const f = fixture(100)
  try {
    const session = { id: f.rows[0]!.sessionId }
    const event = { type: 'session/title' } as const
    // Cordis dispatch wrappers skip removed listeners. Retain the publisher's own callback.
    const callbacks: Array<(owner: typeof session, change: typeof event) => void> = []
    f.ctx.on('internal/listener', (name, callback: (typeof callbacks)[number]) => {
      if (name === 'session/event') callbacks.push(callback)
    })
    await f.mount()
    expect(callbacks).toHaveLength(1)
    await f.ctx.fiber.dispose()
    vi.useFakeTimers()
    for (const callback of callbacks) callback(session, event)
    expect(vi.getTimerCount()).toBe(0)
    expect(f.reader.read).toHaveBeenCalledOnce()
    expect(f.bodies).toHaveLength(1)
  } finally { vi.useRealTimers(); await f.ctx.fiber.dispose() }
})
