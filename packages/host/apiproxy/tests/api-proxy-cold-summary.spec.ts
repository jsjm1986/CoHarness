/** Revision-qualified cold list metadata without retaining authorization or event bodies. */
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import SessionPersistence, { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createApiProxy } from '../src/api-proxy.ts'
import { RpcId } from '../src/api/rpc.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
})

async function fixture(limits: { coldSummaryCacheMaxEntries?: number; coldSummaryCacheMaxBytes?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cold-summary-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const artifact = join(root, 'fixture.log')
  await writeFile(artifact, 'small\n')
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(UserQuestions)
  const records = new Map<SessionId, { header: SessionHeader; revision?: SessionPersistenceRevision; events: SessionEvent[] }>()
  const add = (id: string, time = 100) => {
    const sessionId = SessionId(id)
    records.set(sessionId, {
      header: { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: root, isSeeded: false },
      revision: SessionPersistenceRevision('initial-' + id),
      events: [{ type: 'user/message', seq: SessionSeq(0), time,
        data: createUserMessage({ content: [{ type: 'text', text: 'Synthetic message' }], source: { kind: 'user' } }), surfaceOp: 'append' }],
    })
    return sessionId
  }
  const first = add('first')
  const readFrom = vi.fn(async (id: SessionId) => {
    const record = records.get(id)!
    return { meta: record.header, events: record.events }
  })
  const listSnapshots = vi.fn(async () => [...records.values()].map(({ header, revision }) => ({ header, revision })))
  const provider: {
    listSnapshots: typeof listSnapshots
    openSnapshotListing?: () => typeof listSnapshots
    readRevision: (id: SessionId) => Promise<SessionPersistenceRevision | undefined>
    locate: () => { kind: 'jsonl'; path: string }
    readFrom: typeof readFrom
  } = {
    listSnapshots,
    readRevision: (id: SessionId) => Promise.resolve(records.get(id)?.revision),
    locate: () => ({ kind: 'jsonl', path: artifact }),
    readFrom,
  }
  ctx.provide('sessionPersistence', provider as never)
  const defaults = { cwd: root, defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }), ...limits }
  const api = createApiProxy(ctx, defaults)
  const list = async () => {
    const result = await api.sessions.list({ rpcId: RpcId('cold-summary'), payload: {} })
    expect(result.result.ok).toBe(true)
    if (!result.result.ok) throw new Error('Listing refused')
    return result.result.value.items
  }
  return { ctx, api, records, readFrom, listSnapshots, first, add, list, provider, root }
}

it('keeps tagged model output out of persisted navigation previews without reopening the log', async () => {
  const { api, provider, first, readFrom } = await fixture()
  const indexed = {
    revision: 'r1', asOfSeq: 11, totalTurns: 3, truncated: false,
    items: [
      { turn: 1, startSeq: 0, endSeq: 3, prompt: 'Question', response: '  <thinking>unfinished' },
      { turn: 2, startSeq: 4, endSeq: 7, response: 'Answer' },
      { turn: 3, startSeq: 8, endSeq: 11 },
    ],
  }
  Object.assign(provider, { readHistoryIndex: async () => indexed })
  const { result } = await api.sessions.historyIndex({ rpcId: RpcId('navigation'), payload: { sessionId: first } })
  expect(result).toMatchObject({ ok: true, value: {
    items: [{ turn: 1, prompt: 'Question' }, { turn: 2, response: 'Answer' }, { turn: 3 }],
  } })
  expect(JSON.stringify(result)).not.toContain('thinking')
  expect(readFrom).not.toHaveBeenCalled()
})

it('reuses a verified summary for an unchanged revision and returns independent rows', async () => {
  const f = await fixture()
  const first = await f.list()
  const expected = structuredClone(first)
  first[0]!.updatedAt = 999
  expect(await f.list()).toEqual(expected)
  expect(f.readFrom).toHaveBeenCalledTimes(1)
})

it('folds a listed prefix and uses a fresh body read when its source changed', async () => {
  const f = await fixture()
  const original = f.listSnapshots.getMockImplementation()!
  f.listSnapshots.mockImplementation(async () => (await original()).map(row => ({ ...row, sizeBytes: 5 })))
  const record = f.records.get(f.first)!
  const readListedPrefix = vi.fn<NonNullable<SessionPersistence['readListedPrefix']>>()
    .mockResolvedValueOnce({
      meta: record.header, events: record.events, fromSeq: SessionLogOffset(0), inheritedEventCount: SessionLogOffset(0),
    })
    .mockResolvedValue(undefined)
  f.ctx.set('sessionPersistence', { ...f.provider, readListedPrefix })
  expect(await f.list()).toMatchObject([{ updatedAt: 100 }])
  expect(readListedPrefix).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    header: record.header, revision: record.revision, sizeBytes: 5,
  }), 1024, undefined)
  expect(f.readFrom).not.toHaveBeenCalled()

  record.events = [{ ...record.events[0]!, time: 300 }]
  record.revision = SessionPersistenceRevision('external-change')
  expect(await f.list()).toMatchObject([{ updatedAt: 300 }])
  expect(readListedPrefix).toHaveBeenCalledTimes(2)
  expect(f.readFrom).toHaveBeenCalledTimes(1)
  expect(await f.list()).toMatchObject([{ updatedAt: 300 }])
  expect(f.readFrom).toHaveBeenCalledTimes(1)
})

it('reuses the storage listing reader and observes an external change, removal and addition', async () => {
  const f = await fixture({ coldSummaryCacheMaxEntries: 0 })
  const second = f.add('second')
  const read = vi.fn(f.listSnapshots.getMockImplementation())
  const open = vi.fn(() => read)
  f.provider.openSnapshotListing = open

  expect((await f.list()).map(row => row.sessionId)).toEqual([f.first, second])
  const changed = f.records.get(f.first)!
  changed.revision = SessionPersistenceRevision('external-change')
  changed.events = [{ ...changed.events[0]!, time: 300 }]
  f.records.delete(second)
  const third = f.add('third', 200)
  expect(await f.list()).toMatchObject([
    { sessionId: f.first, updatedAt: 300 },
    { sessionId: third, updatedAt: 200 },
  ])
  expect(open).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledTimes(2)
  expect(f.listSnapshots).not.toHaveBeenCalled()
})

it('serves another listing while the retained storage reader is busy', async () => {
  const f = await fixture({ coldSummaryCacheMaxEntries: 0 })
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const read = vi.fn(async () => {
    entered.resolve(undefined)
    await release.promise
    return f.listSnapshots.getMockImplementation()!()
  })
  f.provider.openSnapshotListing = () => read
  const pending = f.list()
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error('Retained reader was not used') })])
    expect(await f.list()).toMatchObject([{ sessionId: f.first }])
    expect(f.listSnapshots).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(1)
  } finally {
    release.resolve(undefined)
    await pending
  }
})

it('reads again after a source revision or header identity changes', async () => {
  const f = await fixture()
  await f.list()
  const record = f.records.get(f.first)!
  record.revision = SessionPersistenceRevision('appended')
  record.events = [{ ...record.events[0]!, time: 200 }]
  expect(await f.list()).toMatchObject([{ updatedAt: 200 }])
  record.header = { ...record.header, createdAt: 300 }
  expect(await f.list()).toMatchObject([{ updatedAt: 300 }])
  expect(f.readFrom).toHaveBeenCalledTimes(3)
})

it('does not retain unavailable probes or snapshots without a revision', async () => {
  const f = await fixture()
  f.readFrom.mockRejectedValueOnce(new Error('Temporary synthetic read failure'))
  expect(await f.list()).toMatchObject([{ blank: false, updatedAt: 1 }])
  expect(await f.list()).toMatchObject([{ blank: false, updatedAt: 100 }])
  expect(await f.list()).toMatchObject([{ blank: false, updatedAt: 100 }])
  expect(f.readFrom).toHaveBeenCalledTimes(2)
  delete f.records.get(f.first)!.revision
  await f.list()
  await f.list()
  expect(f.readFrom).toHaveBeenCalledTimes(4)
})

it('keeps projection hints fresh while reusing only the verified scalar summary', async () => {
  const f = await fixture()
  let title = 'First title'
  f.ctx.provide('sessionProjectionCache', {
    cachedSnapshot: () => ({ asOfSeq: 0, values: { title } }),
  } as never)
  expect(await f.list()).toMatchObject([{ projections: { values: { title: 'First title' } } }])
  title = 'Second title'
  expect(await f.list()).toMatchObject([{ projections: { values: { title: 'Second title' } } }])
  expect(f.readFrom).toHaveBeenCalledTimes(1)
})

it.each([
  { coldSummaryCacheMaxEntries: 0 },
  { coldSummaryCacheMaxBytes: 0 },
  { coldSummaryCacheMaxBytes: 1 },
])('reads again when memoization is disabled or one entry exceeds %j', async (limits) => {
  const f = await fixture(limits)
  await f.list()
  await f.list()
  expect(f.readFrom).toHaveBeenCalledTimes(2)
})

it('evicts older summaries at the configured entry bound', async () => {
  const f = await fixture({ coldSummaryCacheMaxEntries: 1 })
  await f.list()
  const first = f.records.get(f.first)!
  f.records.delete(f.first)
  const second = f.add('second')
  await f.list()
  f.records.delete(second)
  f.records.set(f.first, first)
  await f.list()
  expect(f.readFrom.mock.calls.map(([id]) => id)).toEqual([f.first, second, f.first])
})

it('does not qualify a body read under a revision that changed while it was pending', async () => {
  const f = await fixture()
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const read = f.readFrom.getMockImplementation()!
  f.readFrom.mockImplementationOnce(async (id) => {
    const value = await read(id)
    entered.resolve(undefined)
    await release.promise
    return value
  })
  const pending = f.list()
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error('Listing settled before the blocked read') })])
    const record = f.records.get(f.first)!
    record.revision = SessionPersistenceRevision('concurrent-append')
    record.events = [{ ...record.events[0]!, time: 200 }]
  } finally {
    release.resolve(undefined)
    await pending
  }
  expect(await f.list()).toMatchObject([{ updatedAt: 200 }])
  await f.list()
  expect(f.readFrom).toHaveBeenCalledTimes(2)
})

it('keeps a successful listing usable when optional revision verification fails', async () => {
  const f = await fixture()
  const list = f.listSnapshots.getMockImplementation()!
  f.listSnapshots.mockImplementationOnce(list).mockRejectedValueOnce(new Error('Synthetic revision read failure'))
  expect(await f.list()).toMatchObject([{ updatedAt: 100 }])
  await f.list()
  await f.list()
  expect(f.readFrom).toHaveBeenCalledTimes(2)
})

it('rechecks current collaboration visibility on every memoized listing', async () => {
  const f = await fixture()
  let readable = true
  const filter = vi.fn(async (ids: readonly SessionId[]) => new Set(readable ? ids : []))
  f.ctx.provide('collaboration', {
    capture: () => ({
      participant: { userId: 7, username: 'synthetic', displayName: 'Synthetic', role: 'user',
        scope: { kind: 'project', projectId: 1, projectName: 'Synthetic', mode: 'rw' } },
      expiresAt: Number.MAX_SAFE_INTEGER,
      signal: new AbortController().signal,
      readableSessionIds: filter,
      authorize: async (id: SessionId) => ({ sessionId: id, rootSessionId: id, mode: 'rw',
        canRead: true, canWrite: true, canManage: false, visibility: 'project', projectId: 1 }),
    }),
  } as never)
  expect(await f.list()).toMatchObject([{ visibility: 'project', projectId: 1 }])
  readable = false
  expect(await f.list()).toEqual([])
  expect(f.readFrom).toHaveBeenCalledTimes(1)
  // Visibility is checked inside the shared baseline and again at the list
  // boundary; the second listing stops at the inner filter.
  expect(filter).toHaveBeenCalledTimes(3)
})

it('does not retain a summary when cancellation arrives during revision verification', async () => {
  const f = await fixture()
  f.ctx.provide('sessionQuery', { searchSessions: async () => ({ items: [], hasMore: false }) } as never)
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const controller = new AbortController()
  const read = f.listSnapshots.getMockImplementation()!
  f.listSnapshots.mockImplementationOnce(read).mockImplementationOnce(async () => {
    entered.resolve(undefined)
    await release.promise
    return read()
  })
  const pending = f.api.sessions.search({ rpcId: RpcId('cancel-summary'), payload: { query: 'Synthetic' } }, controller.signal)
  let result: Awaited<typeof pending>
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error('Search settled before revision verification') })])
    controller.abort(new Error('Synthetic search cancelled'))
  } finally {
    release.resolve(undefined)
    result = await pending
  }
  expect(result.result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  await f.list()
  await f.list()
  expect(f.readFrom).toHaveBeenCalledTimes(2)
})

it('refreshes one hinted Session while detecting unannounced replacements, additions and removals', async () => {
  const f = await fixture({ coldSummaryCacheMaxEntries: 0 })
  const second = f.add('second')
  const third = f.add('third')
  const reader = f.api.openPersonalSessionCatalog()
  const initial = await reader.read([])
  expect(initial.kind).toBe('full')
  expect(initial.items).toEqual(await f.list())
  expect(initial.order).toEqual([f.first, second, third])
  f.readFrom.mockClear()
  f.listSnapshots.mockClear()
  const selected = await reader.read([second, second])
  expect(selected.items.map(item => item.sessionId)).toEqual([second])
  expect(selected.order).toBe(initial.order)
  expect(f.readFrom.mock.calls.map(([id]) => id)).toEqual([second])
  expect(f.listSnapshots).toHaveBeenCalledTimes(1)
  const unchanged = await reader.read([])
  expect(unchanged).toEqual({ kind: 'changes', items: [], order: selected.order, removed: [] })
  expect(unchanged.order).toBe(selected.order)
  expect(f.readFrom).toHaveBeenCalledTimes(1)

  f.records.delete(f.first)
  const record = f.records.get(third)!
  record.events = [{ ...record.events[0]!, time: 200 }]
  record.revision = SessionPersistenceRevision('same-seq-replacement')
  const fourth = f.add('fourth')
  const external = await reader.read([])
  expect(external.order).toEqual([third, second, fourth])
  expect(external.items.map(({ sessionId }) => sessionId)).toEqual([third, fourth])
  expect(external.removed).toEqual([f.first])
  expect(external.order).toEqual((await f.list()).map(item => item.sessionId))

  const secondRecord = f.records.get(second)!
  f.records.delete(second)
  f.records.set(second, secondRecord)
  const reordered = await reader.read([])
  expect(reordered.items).toEqual([])
  expect(reordered.order).toEqual([third, fourth, second])
  expect((await reader.read(undefined)).items).toEqual(await f.list())
  reader.dispose()
})

it('compares cold checkpoint replacements and registry registration changes without viewing untouched units', async () => {
  const f = await fixture()
  const second = f.add('second')
  const records = new Map([[f.first, { title: 'One' }], [second, { title: 'Two' }]])
  const view = vi.fn((header: SessionHeader) => ({ asOfSeq: 0, values: records.get(header.id)! }))
  let registration = 0
  f.ctx.provide('sessionProjections', { get revision() { return registration } } as never)
  const removeCache = f.ctx.provide('sessionProjectionCache', {
    checkpointRevision: (id: SessionId) => records.get(id),
    cachedSnapshot: view,
  } as never)
  const reader = f.api.openPersonalSessionCatalog()
  const initial = await reader.read(undefined)
  const first = records.get(f.first)!
  records.set(f.first, { title: 'New title' })
  expect(records.get(f.first)).not.toBe(first)
  view.mockClear()
  const changed = await reader.read([])
  expect(changed.items).toMatchObject([{ sessionId: f.first, projections: { values: { title: 'New title' } } }])
  expect(changed.order).toBe(initial.order)
  expect(view.mock.calls.map(([{ id }]) => id)).toEqual([f.first])
  registration++
  expect((await reader.read([])).kind).toBe('full')
  removeCache()
  const withoutCache = await reader.read([])
  expect(withoutCache.kind).toBe('full')
  expect(withoutCache.items).toEqual(await f.list())
  reader.dispose()
})

it('uses current full grants for composed authorities and fails a read when its provider changes in flight', async () => {
  const f = await fixture()
  const second = f.add('second')
  let grant = f.first
  const after = vi.fn(async (ids: readonly SessionId[]) => new Set(ids.filter(id => id === grant)))
  const before = vi.fn(async (ids: readonly SessionId[]) => new Map(ids.filter(id => id === grant).map(id => [id, {}])))
  const claims = () => ({
    participant: { userId: 7, scope: { kind: 'personal' } },
    signal: new AbortController().signal, readableSessions: before, readableSessionIds: after,
  })
  const remove = f.ctx.provide('collaboration', { capture: claims } as never)
  const reader = f.api.openPersonalSessionCatalog()
  expect(await reader.read([])).toMatchObject({ kind: 'full', order: [f.first] })
  grant = second
  expect(await reader.read([])).toMatchObject({ kind: 'full', order: [second] })
  expect(after).toHaveBeenCalledTimes(2)
  expect(f.readFrom).toHaveBeenCalledTimes(2)
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  before.mockImplementationOnce(async () => {
    entered.resolve(undefined)
    await release.promise
    return new Map([[second, {}]])
  })
  const reading = reader.read([])
  try {
    await entered.promise
    remove()
    f.ctx.provide('collaboration', { capture: claims } as never)
  } finally { release.resolve(undefined) }
  await expect(reading).rejects.toMatchObject({ code: 'gateway-unavailable' })
  reader.dispose()
})

it('retries an unavailable projection or a failed body read at the same physical revision', async () => {
  const f = await fixture()
  f.readFrom.mockRejectedValueOnce(new Error('Synthetic temporary failure'))
  const view = vi.fn(() => ({ asOfSeq: 0, values: { title: 'Ready' } }))
  const token = {}
  f.ctx.provide('sessionProjectionCache', { checkpointRevision: () => token, cachedSnapshot: view } as never)
  const reader = f.api.openPersonalSessionCatalog()
  view.mockImplementationOnce(() => { throw new Error('Projection unavailable') })
  expect((await reader.read(undefined)).items).toMatchObject([{ updatedAt: 1 }])
  expect((await reader.read([])).items).toMatchObject([{ updatedAt: 100, projections: { values: { title: 'Ready' } } }])
  expect((await reader.read([])).items).toEqual([])
  delete f.records.get(f.first)!.revision
  expect((await reader.read([])).kind).toBe('full')
  expect((await reader.read([])).items).toEqual(await f.list())
  reader.dispose()
})

it('joins interrupted reads without advancing the prior observation or accepting work after disposal', async () => {
  const f = await fixture()
  const reader = f.api.openPersonalSessionCatalog()
  await reader.read(undefined)
  const second = f.add('second')
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const read = f.readFrom.getMockImplementation()!
  f.readFrom.mockImplementationOnce(async (id) => { entered.resolve(undefined); await release.promise; return read(id) })
  const controller = new AbortController()
  const interrupted = reader.read([], controller.signal)
  try {
    await entered.promise
    await expect(reader.read([])).rejects.toThrow('already in progress')
    controller.abort(new Error('Cancelled observation'))
  } finally { release.resolve(undefined) }
  await expect(interrupted).rejects.toThrow('Cancelled observation')
  expect((await reader.read([])).items.map(item => item.sessionId)).toEqual([second])
  reader.dispose()
  await expect(reader.read([])).rejects.toThrow()
})

it('retains one source listing per provider and stops old readers with their Host', async () => {
  const f = await fixture()
  const first = vi.fn(() => f.listSnapshots)
  f.ctx.set('sessionPersistence', { ...f.provider, openSnapshotListing: first } as never)
  const reader = f.api.openPersonalSessionCatalog()
  await reader.read(undefined)
  await reader.read([])
  expect(first).toHaveBeenCalledTimes(1)
  const next = vi.fn(() => f.listSnapshots)
  f.ctx.set('sessionPersistence', { ...f.provider, openSnapshotListing: next } as never)
  expect((await reader.read([])).kind).toBe('full')
  expect(next).toHaveBeenCalledTimes(1)
  await f.ctx.fiber.dispose()
  await expect(reader.read([])).rejects.toThrow()
  expect(next).toHaveBeenCalledTimes(1)
})

it('keeps attached order, draft materialization, cold cwd filtering and same-id lifecycle changes equal to session.list', async () => {
  const f = await fixture()
  f.ctx.provide('agents', { get: () => undefined } as never)
  const noCwd = f.add('no-cwd')
  const withoutCwd = f.records.get(noCwd)!
  const { cwd: _cwd, ...noDirectory } = withoutCwd.header
  withoutCwd.header = noDirectory
  const draft = f.ctx.sessions.create(SessionId('live-draft'), { meta: { cwd: f.root, draft: true } })
  const child = f.ctx.sessions.create(SessionId('live-child'), { meta: { origin: 'subagent', createdAt: 100 } })
  const reader = f.api.openPersonalSessionCatalog()
  const initial = await reader.read(undefined)
  expect(initial.items).toEqual(await f.list())
  expect(initial.order).toEqual([child.id, f.first])
  const empty = await reader.read([])
  expect(empty.order).toBe(initial.order)
  expect(empty.items).toEqual([])
  draft.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Materialized' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const visible = await reader.read([])
  expect(visible.items.map(item => item.sessionId)).toEqual([draft.id])
  expect(visible.order).toEqual((await f.list()).map(item => item.sessionId))
  const reattached = f.ctx.sessions.prepare(f.first, { meta: { createdAt: 1, draft: true } })
  const detach = f.ctx.sessions.enter(reattached)
  f.ctx.sessions.announce(reattached)
  const overlap = await reader.read([])
  expect(overlap.items).toEqual((await f.list()).filter(item => item.sessionId === f.first))
  expect(overlap.order).toEqual((await f.list()).map(item => item.sessionId))
  await detach()
  const detached = await reader.read([])
  expect(detached.items).toEqual((await f.list()).filter(item => item.sessionId === f.first))
  const replacement = f.ctx.sessions.prepare(f.first, { meta: { createdAt: 205 } })
  const unmount = f.ctx.sessions.enter(replacement)
  f.ctx.sessions.announce(replacement)
  const recreated = await reader.read([])
  expect(recreated.items).toEqual((await f.list()).filter(item => item.sessionId === f.first))
  expect(recreated.order).toEqual((await f.list()).map(item => item.sessionId))
  await unmount()
  reader.dispose()
})

it('rechecks the source after probing a log and never qualifies a different read under the original revision', async () => {
  const f = await fixture({ coldSummaryCacheMaxEntries: 0 })
  const reader = f.api.openPersonalSessionCatalog()
  const record = f.records.get(f.first)!
  f.readFrom.mockResolvedValueOnce({ meta: record.header, events: [{ ...record.events[0]!, time: 250 }] })
  const version = vi.spyOn(f.provider, 'readRevision')
  version.mockResolvedValueOnce(SessionPersistenceRevision('during-cold-probe'))
  expect((await reader.read(undefined)).items).toMatchObject([{ updatedAt: 250 }])
  expect((await reader.read([])).items).toMatchObject([{ updatedAt: 100 }])
  expect(version).toHaveBeenCalledTimes(2)
  expect((await reader.read([])).items).toEqual([])
  reader.dispose()
})

it('uses full snapshots when header-only persistence or a checkpoint store cannot certify its rows', async () => {
  const f = await fixture()
  const reader = f.api.openPersonalSessionCatalog()
  f.ctx.set('sessionPersistence', {
    listHeaders: () => Promise.resolve([...f.records.values()].map(row => row.header)),
    readFrom: f.readFrom, locate: f.provider.locate,
  } as never)
  expect((await reader.read([])).kind).toBe('full')
  expect((await reader.read([])).items).toEqual(await f.list())
  f.ctx.set('sessionPersistence', f.provider as never)
  f.ctx.provide('sessionProjectionCache', {
    checkpointRevision: () => { throw new Error('Checkpoint storage unavailable') },
    cachedSnapshot: () => ({ asOfSeq: 0, values: { title: 'Cached' } }),
  } as never)
  expect((await reader.read([])).kind).toBe('full')
  expect((await reader.read([])).items).toEqual(await f.list())
  f.ctx.provide('collaborationRequired', true)
  await expect(reader.read([])).rejects.toMatchObject({ code: 'gateway-unavailable' })
  reader.dispose()
})

it('retries an optional source check that fails and handles a hinted id absent from memory and storage', async () => {
  const f = await fixture()
  const reader = f.api.openPersonalSessionCatalog()
  vi.spyOn(f.provider, 'readRevision').mockRejectedValueOnce(new Error('Revision unavailable'))
  await reader.read(undefined)
  expect((await reader.read([SessionId('missing')])).items.map(row => row.sessionId)).toEqual([f.first])
  expect((await reader.read([])).items).toEqual([])
  f.ctx.set('sessionPersistence', undefined)
  expect(await reader.read([])).toEqual({ kind: 'full', items: [], removed: [], order: [] })
  reader.dispose()
})

it('confirms multiple cold probes with a single directory read and retries sources absent from that read', async () => {
  const f = await fixture()
  const second = f.add('second')
  const compatibility = Object.create(SessionPersistence.prototype) as SessionPersistence
  Object.assign(compatibility, { listSnapshots: f.listSnapshots, locate: f.provider.locate, readFrom: f.readFrom })
  f.ctx.set('sessionPersistence', compatibility)
  const entries = f.listSnapshots.getMockImplementation()!
  f.listSnapshots.mockImplementationOnce(entries)
    .mockImplementationOnce(async () => (await entries()).filter(row => row.header.id !== second))
  const reader = f.api.openPersonalSessionCatalog()
  const full = await reader.read(undefined)
  expect(full.order).toEqual([f.first, second])
  expect(f.listSnapshots).toHaveBeenCalledTimes(2)
  expect((await reader.read([])).items.map(row => row.sessionId)).toEqual([second])
  expect(f.listSnapshots).toHaveBeenCalledTimes(4)
  reader.dispose()
})

it('discards an observation when storage is replaced while its directory read is suspended', async () => {
  const f = await fixture()
  const reader = f.api.openPersonalSessionCatalog()
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const entries = f.listSnapshots.getMockImplementation()!
  f.listSnapshots.mockImplementationOnce(async () => {
    entered.resolve(undefined)
    await release.promise
    return entries()
  })
  const read = reader.read([])
  const replacement = vi.fn(f.readFrom.getMockImplementation())
  try {
    await entered.promise
    f.ctx.set('sessionPersistence', { ...f.provider, readFrom: replacement } as never)
  } finally { release.resolve(undefined) }
  await expect(read).rejects.toThrow('sources changed')
  expect(replacement).not.toHaveBeenCalled()
  const restored = await reader.read([])
  expect(restored.kind).toBe('full')
  expect(restored.items).toEqual(await f.list())
  reader.dispose()
})

it('serves non-draft cold sessions as visible when a stale blank cache hint cannot be verified by probing', async () => {
  const f = await fixture({ coldSummaryCacheMaxEntries: 0 })
  const staleHint = { blank: true, updatedAt: 50, visibleContentSeq: null }
  f.ctx.provide('sessionProjectionCache', {
    cachedSnapshot: () => ({ asOfSeq: 0, values: { sessionListMetadata: staleHint } }),
  } as never)

  // Oversized artifact (> default 1024 byte blank probe ceiling) skips the body read; stale blank: true must not hide it.
  await writeFile(join(f.root, 'fixture.log'), 'x'.repeat(2048))
  expect(await f.list()).toMatchObject([{ sessionId: f.first, blank: false }])

  // Small artifact whose body probe throws must also stay visible despite stale blank: true.
  await writeFile(join(f.root, 'fixture.log'), 'small\n')
  f.readFrom.mockRejectedValueOnce(new Error('probe read failed'))
  expect(await f.list()).toMatchObject([{ sessionId: f.first, blank: false }])

  // Still-draft sessions keep failing closed (hidden) when a probe fails.
  const draftId = f.add('draft-stale')
  f.records.get(draftId)!.header = { ...f.records.get(draftId)!.header, draft: true }
  f.readFrom.mockImplementation(async () => { throw new Error('probe failed') })
  const listedIds = (await f.list()).map(row => row.sessionId)
  expect(listedIds).toContain(f.first)
  expect(listedIds).not.toContain(draftId)
})

it('checks large drafts one at a time and keeps blank drafts hidden despite a stale projection', async () => {
  const f = await fixture()
  const chat = f.add('draft-chat')
  const blank = f.add('draft-blank')
  for (const id of [chat, blank]) {
    const record = f.records.get(id)!
    record.header = { ...record.header, draft: true }
  }
  f.records.get(blank)!.events = []
  f.ctx.provide('sessionProjectionCache', {
    cachedSnapshot: () => ({ asOfSeq: 0, values: { sessionListMetadata: { blank: true, visibleContentSeq: null, lastPromptAt: null } } }),
  } as never)
  await writeFile(join(f.root, 'fixture.log'), 'x'.repeat(2048))
  const read = f.readFrom.getMockImplementation()!
  const entered = Promise.withResolvers<undefined>()
  const pending = Promise.withResolvers<undefined>()
  f.readFrom.mockImplementationOnce(async (id) => {
    entered.resolve(undefined)
    await pending.promise
    return read(id)
  })
  const listing = f.list()
  try {
    await entered.promise
    expect(f.readFrom).toHaveBeenCalledOnce()
    expect(f.readFrom.mock.calls[0]![0]).toBe(chat)
  } finally { pending.resolve(undefined) }
  const items = await listing
  expect(items).toContainEqual(expect.objectContaining({ sessionId: chat, blank: false, updatedAt: 100 }))
  expect(items.map(item => item.sessionId)).toEqual([chat, f.first])
  expect(f.readFrom).toHaveBeenCalledTimes(2)
})

it('retries an unreadable draft and a mismatched header before retaining its conversation', async () => {
  const f = await fixture()
  const record = f.records.get(f.first)!
  record.header = { ...record.header, draft: true }
  await writeFile(join(f.root, 'fixture.log'), 'x'.repeat(2048))
  f.readFrom.mockRejectedValueOnce(new Error('retry later'))
    .mockResolvedValueOnce({ meta: { ...record.header, createdAt: 2 }, events: [] })
  const reader = f.api.openPersonalSessionCatalog()
  try {
    expect((await reader.read(undefined)).items).toEqual([])
    expect((await reader.read([])).items).toEqual([])
    expect((await reader.read([])).items).toMatchObject([{ sessionId: f.first, blank: false }])
    expect((await reader.read([])).items).toEqual([])
    expect(f.readFrom).toHaveBeenCalledTimes(3)
  } finally { reader.dispose() }
})
