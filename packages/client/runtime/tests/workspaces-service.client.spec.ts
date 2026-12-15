import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { SessionId, WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-remotes/client'
import { SessionRuntime } from '../src/client/sessions/service.ts'
import { createTestSessionRuntimePool } from './session-pool-fixture.client.ts'
import { clientSessionKey } from '@deepseek-ai/dsh-host-apiproxy/api'
import { WorkspaceManager } from '../src/client/workspaces/manager.ts'
import { DirectoryBrowseError, WorkspaceCreateError, WorkspaceRuntime } from '../src/client/workspaces/service.ts'
import { FakeApiClient, deferred, err, fakeRemote, ok } from './fake-api.client.ts'

const sid = (id: string): SessionId => id as SessionId
const wid = (id: string): WorkspaceId => id as WorkspaceId

function callField(call: unknown, key: string): unknown {
  return typeof call === 'object' && call !== null && !Array.isArray(call)
    ? (call as Record<string, unknown>)[key]
    : undefined
}

function workspace(id: string, sessionIds: SessionId[] = [], createdAt = '2026-01-01T00:00:00.000Z'): WorkspaceView {
  return {
    workspaceId: wid(id), path: `/w/${id}`, title: id, sessionIds,
    createdAt, updatedAt: createdAt,
  }
}

it('keeps Workspace projection sources during dependent disposal and detaches them when it finishes', async () => {
  const ctx = new Context()
  const api = new FakeApiClient()
  const sessions = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { persistSelection: false })
  const owner = ctx.plugin((scope) => { new WorkspaceRuntime(scope, api, sessions) })
  await owner.await()
  const workspaces = ctx.get('workspaces') as WorkspaceRuntime
  const projected = vi.fn()
  const stop = workspaces.list.subscribe(projected)
  const gate = deferred<undefined>()
  const draining = deferred<undefined>()
  const consumer = ctx.inject(['workspaces'], (scope) => {
    scope.effect(() => async () => { draining.resolve(undefined); await gate.promise })
  })
  try {
    await consumer.await()
    const disposal = owner.dispose()
    await draining.promise
    await workspaces.handleConnected()
    expect(projected).toHaveBeenCalled()
    projected.mockClear()
    await sessions.refresh()
    expect(projected).toHaveBeenCalled()
    gate.resolve(undefined)
    await disposal
    projected.mockClear()
    workspaces.handleDisconnected()
    await sessions.refresh()
    expect(projected).not.toHaveBeenCalled()
  } finally { gate.resolve(undefined); stop(); await ctx.fiber.dispose() }
})

it.each(['plain', 'encoded-looking'] as const)('keeps %s draft reservations in wire identity through repeated pooled creates', async (kind) => {
  const raw = kind === 'plain' ? sid('private-draft') : clientSessionKey({ kind: 'project', projectId: 8 }, sid('private-draft'))
  const target = { kind: 'project' as const, projectId: 7 }
  const storage = new Map<string, string>([['dsh.workspace.drafts.v1', JSON.stringify({
    alpha: { draftId: 'draft-reservation', sessionId: raw, workspacePath: '/w/alpha' },
  })]])
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) },
    removeItem: (key: string) => { storage.delete(key) },
  })
  const ctx = new Context()
  await ctx.plugin(() => {}).await()
  const api = new FakeApiClient()
  api.onList = async () => ok({ items: [] })
  api.onWorkspaceList = async () => ok({ items: [workspace('alpha')] })
  api.onCreate = async request => ok({ sessionId: callField(request, 'sessionId') as SessionId })
  const base = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { provideService: false })
  const pool = createTestSessionRuntimePool(ctx, base, {
    metadataTiming: { requestTimeoutMs: 15000, retryAfterMs: 10000 }, api, isLoopback: false, interactions: 'none',
    hostDescription: { getSnapshot: () => undefined, subscribe: () => () => {} },
    state: { getSnapshot: () => undefined, subscribe: () => () => {} },
    rpc: { call: () => Promise.reject(new Error('Unexpected Remote')) },
    reconnect: () => {}, start: () => ({ stop: () => {} }),
  }, fakeRemote(api))
  pool.setBaseRuntimeTarget(target)
  const workspaces = new WorkspaceRuntime(ctx, api, pool)
  try {
    await Promise.all([workspaces.refresh(), base.refresh()])
    const key = clientSessionKey(target, raw)
    await expect(workspaces.connectWorkspace(wid('alpha'))).resolves.toBe(key)
    await expect(workspaces.connectWorkspace(wid('alpha'))).resolves.toBe(key)
    expect(api.callsOf('session.create')).toHaveLength(2)
    expect(api.callsOf('session.create').map(call => callField(call, 'sessionId'))).toEqual([raw, raw])
    expect(JSON.parse(storage.get('dsh.workspace.drafts.v1')!)).toMatchObject({ alpha: { sessionId: raw } })
    api.onList = async () => ok({ items: [{ sessionId: raw, updatedAt: 2, running: false, blank: false, cwd: '/w/alpha' }] })
    await base.refresh()
    expect(JSON.parse(storage.get('dsh.workspace.drafts.v1')!)).toEqual({})
  } finally { await ctx.fiber.dispose(); vi.unstubAllGlobals() }
})

it.each(['localStorage', 'sessionStorage'] as const)('opens a workspace when the %s getter is denied', async (name) => {
  const ctx = new Context()
  await ctx.plugin(() => {}).await()
  const api = new FakeApiClient()
  const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
  if (name === 'sessionStorage') {
    vi.stubGlobal('location', { search: '?dshRuntime=mine' })
    ctx.provide('projectUiPolicy', { getSnapshot: () => ({ verifiedAccountId: 1 }), subscribe: () => () => {} } as never)
  }
  const getter = vi.fn(() => { throw new DOMException('Unavailable', 'SecurityError') })
  vi.stubGlobal(name, undefined)
  Object.defineProperty(globalThis, name, { configurable: true, get: getter })
  try {
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    workspaces.setDirectoryState('ready')
    expect(getter).toHaveBeenCalled()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('retries failed workspace recovery writes and skips unchanged indices on subsequent directory updates', async () => {
  let blocked = true
  const write = vi.fn(() => { if (blocked) throw new Error('Storage busy') })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: write })
  const ctx = new Context()
  await ctx.plugin(() => {}).await()
  try {
    const api = new FakeApiClient()
    const workspaces = new WorkspaceRuntime(ctx, api, new SessionRuntime(ctx, api, fakeRemote(api)))
    workspaces.setDirectoryState('loading')
    const failed = write.mock.calls.length
    expect(failed).toBeGreaterThan(0)
    blocked = false
    workspaces.setDirectoryState('ready')
    expect(write).toHaveBeenCalledTimes(failed + 1)
    workspaces.setDirectoryState('loading')
    workspaces.setDirectoryState('ready')
    expect(write).toHaveBeenCalledTimes(failed + 1)
  } finally { await ctx.fiber.dispose(); vi.unstubAllGlobals() }
})

describe('WorkspaceManager', () => {
  it('discards a disconnected baseline and lets the next generation refresh independently', async () => {
    const api = new FakeApiClient()
    const old = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    const next = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    const list = vi.spyOn(api.workspace, 'list')
    api.onWorkspaceList = () => old.promise
    const manager = new WorkspaceManager(api)
    const oldResult = manager.handleConnected()
    const oldSignal = list.mock.calls[0]?.[1]
    expect(manager.getSnapshot().state).toBe('loading')
    manager.handleDisconnected()
    expect(oldSignal?.aborted).toBe(true)
    expect(manager.getSnapshot().state).toBe('idle')
    api.onWorkspaceList = () => next.promise
    const nextResult = manager.handleConnected()
    next.resolve(ok({ items: [workspace('next')], archivedSessionIds: [], archiveRevision: 2 }))
    await expect(nextResult).resolves.toEqual({ archivedSessionIds: [], archiveRevision: 2 })
    old.resolve(ok({ items: [workspace('old')], archivedSessionIds: [sid('old')], archiveRevision: 9 }))
    await expect(oldResult).resolves.toBeUndefined()
    expect(manager.getSnapshot()).toMatchObject({ items: [workspace('next')], archivedSessionIds: [], archiveRevision: 2 })
    expect(api.callsOf('workspace.list')).toHaveLength(2)
    manager.handleDisconnected()
  })

  it('shares the installed archive revision after frame replay and retries a refused baseline', async () => {
    const api = new FakeApiClient()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    api.onWorkspaceList = () => gate.promise
    const manager = new WorkspaceManager(api)
    const connected = manager.handleConnected()
    const concurrent = manager.refresh()
    manager.handleHostEnvelope({ rpcId: 'archive-newer' as never, payload: {
      type: 'host/archived-sessions-changed', archivedSessionIds: [], archiveRevision: 2,
    } })
    manager.handleHostEnvelope({ rpcId: 'workspace-newer' as never, payload: {
      type: 'host/workspace-changed', workspace: workspace('newer'),
    } })
    gate.resolve(ok({ items: [workspace('baseline')], archivedSessionIds: [sid('stale')], archiveRevision: 1 }))
    await expect(connected).resolves.toEqual({ archivedSessionIds: [], archiveRevision: 2 })
    await concurrent
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['newer', 'baseline'])
    expect(api.callsOf('workspace.list')).toHaveLength(1)
    api.onWorkspaceList = async () => err({ code: 'internal', message: 'refused', details: {} })
    await expect(manager.handleConnected()).resolves.toBeUndefined()
    expect(manager.getSnapshot().state).toBe('error')
    api.onWorkspaceList = async () => ok({ items: [], archivedSessionIds: [sid('recovered')], archiveRevision: 3 })
    await expect(manager.handleConnected()).resolves.toEqual({ archivedSessionIds: [sid('recovered')], archiveRevision: 3 })
    expect(api.callsOf('workspace.list')).toHaveLength(3)
    manager.handleDisconnected()
  })

  it('replays changed frames over hydration and adopts the durable order on refresh', async () => {
    const api = new FakeApiClient()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    api.onWorkspaceList = () => gate.promise
    const manager = new WorkspaceManager(api)
    const hydration = manager.refresh()
    manager.handleHostEnvelope({
      rpcId: 'changed' as never,
      payload: { type: 'host/workspace-changed', workspace: workspace('new') },
    })
    gate.resolve(ok({ items: [workspace('old')] as never[] }))
    await hydration
    expect(manager.getSnapshot()).toMatchObject({ phase: 'ready', state: 'idle' })
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['new', 'old'])

    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('old'), workspace('new')] as never[],
    }))
    await manager.refresh()
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['old', 'new'])
  })

  it.each(['2025-12-01', '2026-01-02'])('keeps a newer list baseline over an update from %s', async (updatedAt) => {
    const api = new FakeApiClient()
    const manager = new WorkspaceManager(api)
    const baseline = workspace('one')
    api.onWorkspaceList = async () => ok({ items: [baseline] as never[] })
    await manager.refresh()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    api.onWorkspaceList = () => gate.promise
    const refreshing = manager.refresh()
    manager.handleHostEnvelope({
      rpcId: 'changed' as never,
      payload: { type: 'host/workspace-changed', workspace: { ...baseline, title: 'Earlier', updatedAt } },
    })
    gate.resolve(ok({ items: [{ ...baseline, title: 'Latest', updatedAt: '2026-01-03' }] as never[] }))
    await refreshing
    expect(manager.getSnapshot().items[0]?.title).toBe('Latest')
  })

  it('single-flights refreshes and exposes result and transport failures independently of readiness', async () => {
    const api = new FakeApiClient()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    api.onWorkspaceList = () => gate.promise
    const manager = new WorkspaceManager(api)
    const first = manager.refresh()
    const second = manager.refresh()
    expect(manager.getSnapshot().state).toBe('loading')
    gate.resolve(ok({ items: [] }))
    await Promise.all([first, second])
    expect(api.callsOf('workspace.list')).toHaveLength(1)

    api.onWorkspaceList = () => Promise.resolve(err({ code: 'internal', message: 'down', details: {} }))
    await manager.refresh()
    expect(manager.getSnapshot()).toMatchObject({ phase: 'ready', state: 'error', error: { message: 'down' } })
    api.onWorkspaceList = () => Promise.reject(new Error('wire down'))
    await manager.refresh()
    expect(manager.getSnapshot()).toMatchObject({ phase: 'ready', state: 'error', error: { message: 'wire down' } })
  })

  it('creates by path, prepends a new row, and folds failures', async () => {
    const api = new FakeApiClient()
    const manager = new WorkspaceManager(api)
    api.onWorkspaceCreate = payload => Promise.resolve(ok({
      workspace: workspace('created', [], '2026-02-01T00:00:00.000Z'),
      created: true,
      payload,
    } as never))
    await expect(manager.create({ path: '/w/created' })).resolves.toMatchObject({ ok: true })
    expect(api.callsOf('workspace.create')).toEqual([{ path: '/w/created' }])
    expect(manager.getSnapshot().items[0]?.workspaceId).toBe('created')

    api.onWorkspaceCreate = () => Promise.reject(new Error('create transport'))
    await expect(manager.create({ path: '/w/existing' })).resolves.toMatchObject({
      ok: false, error: { code: 'internal', message: 'create transport' },
    })
  })

  it('reorders optimistically while newer Host frames outrank unary echoes and failures roll back', async () => {
    const api = new FakeApiClient()
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('one'), workspace('two'), workspace('three')] as never[],
    }))
    const manager = new WorkspaceManager(api)
    await manager.refresh()

    const gate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceInsertBefore']>>>()
    api.onWorkspaceInsertBefore = () => gate.promise
    const pending = manager.insertBefore(wid('three'), wid('one'))
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['three', 'one', 'two'])
    manager.handleHostEnvelope({
      rpcId: 'newer-order' as never,
      payload: {
        type: 'host/workspace-order-changed',
        workspaceIds: [wid('one'), wid('three'), wid('two')],
      },
    })
    gate.resolve(ok({ workspaceIds: [wid('three'), wid('one'), wid('two')] }))
    await pending
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['one', 'three', 'two'])

    api.onWorkspaceInsertBefore = () => Promise.resolve(err({
      code: 'workspace-not-found', message: 'gone', details: { workspaceId: 'three' },
    }))
    const rejected = manager.insertBefore(wid('three'))
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['one', 'two', 'three'])
    await expect(rejected).resolves.toMatchObject({ ok: false })
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['one', 'three', 'two'])

    api.onWorkspaceInsertBefore = () => Promise.reject(new Error('transport down'))
    const disconnected = manager.insertBefore(wid('three'), wid('one'))
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['three', 'one', 'two'])
    await expect(disconnected).rejects.toThrow('transport down')
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['one', 'three', 'two'])
  })

  it('rolls overlapping rejected reorders back to the last Host-confirmed order', async () => {
    const api = new FakeApiClient()
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('one'), workspace('two'), workspace('three')] as never[],
    }))
    const manager = new WorkspaceManager(api)
    await manager.refresh()
    const firstGate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceInsertBefore']>>>()
    const secondGate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceInsertBefore']>>>()
    let request = 0
    api.onWorkspaceInsertBefore = () => request++ === 0 ? firstGate.promise : secondGate.promise

    const first = manager.insertBefore(wid('three'), wid('one'))
    const second = manager.insertBefore(wid('two'), wid('three'))
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['two', 'three', 'one'])

    firstGate.resolve(err({
      code: 'workspace-not-found', message: 'first rejected', details: { workspaceId: 'three' },
    }))
    await expect(first).resolves.toMatchObject({ ok: false })
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['two', 'three', 'one'])

    secondGate.resolve(err({
      code: 'workspace-not-found', message: 'second rejected', details: { workspaceId: 'two' },
    }))
    await expect(second).resolves.toMatchObject({ ok: false })
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['one', 'two', 'three'])
  })

  it('replays removal over an in-flight baseline and ignores duplicate or late updates', async () => {
    const api = new FakeApiClient()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    api.onWorkspaceList = () => gate.promise
    const manager = new WorkspaceManager(api)
    const hydration = manager.refresh()
    manager.handleHostEnvelope({
      rpcId: 'removed' as never,
      payload: { type: 'host/workspace-removed', workspaceId: wid('gone') },
    })
    gate.resolve(ok({ items: [workspace('gone'), workspace('kept')] as never[] }))
    await hydration
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['kept'])

    manager.handleHostEnvelope({
      rpcId: 'late-change' as never,
      payload: { type: 'host/workspace-changed', workspace: workspace('gone') },
    })
    manager.handleHostEnvelope({
      rpcId: 'duplicate-remove' as never,
      payload: { type: 'host/workspace-removed', workspaceId: wid('gone') },
    })
    expect(manager.getSnapshot().items.map(item => item.workspaceId)).toEqual(['kept'])
  })

  it('removes from the unary delete echo while a refresh is in flight', async () => {
    const api = new FakeApiClient()
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('gone')] as never[] }))
    const manager = new WorkspaceManager(api)
    await manager.refresh()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    api.onWorkspaceList = () => gate.promise
    const refresh = manager.refresh()

    await expect(manager.delete(wid('gone'))).resolves.toMatchObject({ ok: true })
    expect(api.callsOf('workspace.delete')).toEqual([{ workspaceId: 'gone' }])
    expect(manager.getSnapshot().items).toEqual([])
    gate.resolve(ok({ items: [workspace('gone')] as never[] }))
    await refresh
    expect(manager.getSnapshot().items).toEqual([])
  })

  it('does not let an older concurrent archive echo re-show a session', async () => {
    const api = new FakeApiClient()
    const first = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceArchiveSession']>>>()
    const second = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceArchiveSession']>>>()
    api.onWorkspaceArchiveSession = payload =>
      (payload as { sessionId: SessionId }).sessionId === sid('s1') ? first.promise : second.promise
    const manager = new WorkspaceManager(api)

    const archiveFirst = manager.archiveSession(sid('s1'))
    const archiveSecond = manager.archiveSession(sid('s2'))
    second.resolve(ok({ archivedSessionIds: [sid('s1'), sid('s2')] }))
    await archiveSecond
    first.resolve(ok({ archivedSessionIds: [sid('s1')] }))
    await archiveFirst

    expect(manager.getSnapshot().archivedSessionIds).toEqual([sid('s1'), sid('s2')])
    manager.handleHostEnvelope({
      rpcId: 'divergent-frame' as never,
      payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [sid('s3')] },
    } as never)
    expect(manager.getSnapshot().archivedSessionIds).toEqual([sid('s1'), sid('s2'), sid('s3')])
  })

  it('does not install a whole-set echo returned by a foreign runtime', async () => {
    const api = new FakeApiClient()
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [], archivedSessionIds: [sid('s-local')], pinnedSessionIds: [sid('s-local')],
    }))
    api.onWorkspaceArchiveSession = () => Promise.resolve(ok({ archivedSessionIds: [sid('s-foreign')] }))
    api.onWorkspacePinSession = () => Promise.resolve(ok({ pinnedSessionIds: [sid('s-foreign')] }))
    api.onWorkspaceUnpinSession = () => Promise.resolve(ok({ pinnedSessionIds: [sid('s-foreign')] }))
    const manager = new WorkspaceManager(api, id => id !== sid('s-foreign'))
    await manager.refresh()
    expect(manager.getSnapshot().archivedSessionIds).toEqual([sid('s-local')])
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([sid('s-local')])

    // The routed call lands on the owning runtime and returns that
    // registry's set; the mirrored baseline must not adopt it.
    await expect(manager.archiveSession(sid('s-foreign'))).resolves.toMatchObject({ ok: true })
    expect(manager.getSnapshot().archivedSessionIds).toEqual([sid('s-local')])
    await expect(manager.pinSession(sid('s-foreign'))).resolves.toMatchObject({ ok: true })
    await expect(manager.unpinSession(sid('s-foreign'))).resolves.toMatchObject({ ok: true })
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([sid('s-local')])
  })

  it('drops the archived session pin for a qualified local id', async () => {
    const api = new FakeApiClient()
    const key = clientSessionKey({ kind: 'personal' }, sid('s1'))
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [], archivedSessionIds: [], pinnedSessionIds: [sid('s1')] }))
    api.onWorkspaceArchiveSession = () => Promise.resolve(ok({ archivedSessionIds: [sid('s1')] }))
    const manager = new WorkspaceManager(api, () => true)
    await manager.refresh()
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([sid('s1')])
    // Callers pass the pooled key while the mirrored set stores raw Host
    // ids; the pin-drop compares the de-qualified form.
    await manager.archiveSession(key)
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([])
  })

  it('merges a stale archive frame before a newer refresh baseline', async () => {
    const api = new FakeApiClient()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    api.onWorkspaceList = () => gate.promise
    const manager = new WorkspaceManager(api)
    const refresh = manager.refresh()
    manager.handleHostEnvelope({
      rpcId: 'stale-frame' as never,
      payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [sid('s1')] },
    } as never)
    gate.resolve(ok({ items: [], archivedSessionIds: [sid('s1'), sid('s2')] }))
    await refresh
    expect(manager.getSnapshot().archivedSessionIds).toEqual([sid('s1'), sid('s2')])
  })

  it('uses a newer revision to restore an archived row instead of merging the old set', async () => {
    const api = new FakeApiClient()
    const manager = new WorkspaceManager(api)
    manager.handleHostEnvelope({
      rpcId: 'archive' as never,
      payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [sid('s1')], archiveRevision: 1 },
    } as never)
    manager.handleHostEnvelope({
      rpcId: 'restore' as never,
      payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [], archiveRevision: 2 },
    } as never)
    expect(manager.getSnapshot().archivedSessionIds).toEqual([])
    manager.handleHostEnvelope({
      rpcId: 'stale' as never,
      payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [sid('s1')], archiveRevision: 1 },
    } as never)
    expect(manager.getSnapshot().archivedSessionIds).toEqual([])
  })

  it('keeps overlapping rejected edits out of the durable shell and retains independent pending restores', async () => {
    const api = new FakeApiClient()
    api.onWorkspaceList = async () => ok({
      items: [workspace('one')], archivedSessionIds: [sid('a'), sid('b')], pinnedSessionIds: [], archiveRevision: 3,
    })
    const manager = new WorkspaceManager(api)
    await manager.refresh()
    const first = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceRename']>>>()
    const second = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceRename']>>>()
    api.onWorkspaceRename = () => first.promise
    const earlier = manager.rename(wid('one'), 'Earlier')
    api.onWorkspaceRename = () => second.promise
    const later = manager.rename(wid('one'), 'Later')
    expect(manager.getSnapshot().items[0]?.title).toBe('Later')
    expect(manager.confirmedSnapshot().items[0]?.title).toBe('one')
    const denied = err<never>({ code: 'internal', message: 'Unavailable', details: {} })
    first.resolve(denied)
    await earlier
    second.resolve(denied)
    await later
    expect(manager.getSnapshot().items[0]?.title).toBe('one')

    const restoreA = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceUnarchiveSession']>>>()
    const restoreB = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceUnarchiveSession']>>>()
    api.onWorkspaceUnarchiveSession = () => restoreA.promise
    const a = manager.unarchiveSession(sid('a'))
    api.onWorkspaceUnarchiveSession = () => restoreB.promise
    const b = manager.unarchiveSession(sid('b'))
    expect(manager.getSnapshot().archivedSessionIds).toEqual([])
    expect(manager.confirmedSnapshot().archivedSessionIds).toEqual(['a', 'b'])
    restoreA.resolve(denied)
    await a
    expect(manager.getSnapshot().archivedSessionIds).toEqual(['a'])
    restoreB.resolve(denied)
    await b
    expect(manager.getSnapshot().archivedSessionIds).toEqual(['a', 'b'])
  })

  it('accepts a live archive baseline with a lower revision than the disk preview', async () => {
    const api = new FakeApiClient()
    const manager = new WorkspaceManager(api)
    manager.hydrateShell({ items: [workspace('one')], archivedSessionIds: [sid('cached')], pinnedSessionIds: [], archiveRevision: 90 })
    expect(manager.confirmedSnapshot().archivedSessionIds).toEqual([])
    api.onWorkspaceList = async () => ok({ items: [], archivedSessionIds: [sid('actual')], pinnedSessionIds: [], archiveRevision: 1 })
    await manager.refresh()
    expect(manager.getSnapshot().archivedSessionIds).toEqual(['actual'])
  })

  it('applies optimistic pin/unpin, rename, delete, session reorder, and unarchive with rollback on failure', async () => {
    const api = new FakeApiClient()
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('one', [sid('s1'), sid('s2')]), workspace('two')] as never[],
      archivedSessionIds: [sid('s-arch')],
      pinnedSessionIds: [sid('s1')],
      archiveRevision: 1,
    }))
    const manager = new WorkspaceManager(api)
    await manager.refresh()

    // Optimistic rename + rollback on error and throw.
    const renameGate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceRename']>>>()
    api.onWorkspaceRename = () => renameGate.promise
    const renaming = manager.rename(wid('one'), 'renamed')
    expect(manager.getSnapshot().items[0]?.title).toBe('renamed')
    renameGate.resolve(err({ code: 'workspace-not-found', message: 'denied', details: { workspaceId: 'one' } }))
    await expect(renaming).resolves.toMatchObject({ ok: false })
    expect(manager.getSnapshot().items[0]?.title).toBe('one')

    api.onWorkspaceRename = () => Promise.reject(new Error('rename wire down'))
    const renameThrow = manager.rename(wid('one'), 'transient')
    expect(manager.getSnapshot().items[0]?.title).toBe('transient')
    await expect(renameThrow).rejects.toThrow('rename wire down')
    expect(manager.getSnapshot().items[0]?.title).toBe('one')

    // Optimistic delete + rollback on error and throw.
    const deleteGate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceDelete']>>>()
    api.onWorkspaceDelete = () => deleteGate.promise
    const deleting = manager.delete(wid('two'))
    expect(manager.getSnapshot().items.map(i => i.workspaceId)).toEqual(['one'])
    deleteGate.resolve(err({ code: 'workspace-not-found', message: 'busy', details: { workspaceId: 'two' } }))
    await expect(deleting).resolves.toMatchObject({ ok: false })
    expect(manager.getSnapshot().items.map(i => i.workspaceId)).toEqual(['one', 'two'])

    api.onWorkspaceDelete = () => Promise.reject(new Error('delete wire down'))
    const deleteThrow = manager.delete(wid('two'))
    expect(manager.getSnapshot().items.map(i => i.workspaceId)).toEqual(['one'])
    await expect(deleteThrow).rejects.toThrow('delete wire down')
    expect(manager.getSnapshot().items.map(i => i.workspaceId)).toEqual(['one', 'two'])

    // Optimistic insertSessionBefore + rollback on error and throw.
    const reorderGate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceInsertSessionBefore']>>>()
    api.onWorkspaceInsertSessionBefore = () => reorderGate.promise
    const reordering = manager.insertSessionBefore(wid('one'), sid('s2'), sid('s1'))
    expect(manager.getSnapshot().items[0]?.sessionIds).toEqual([sid('s2'), sid('s1')])
    reorderGate.resolve(err({ code: 'workspace-not-found', message: 'bad order', details: { workspaceId: 'one' } }))
    await expect(reordering).resolves.toMatchObject({ ok: false })
    expect(manager.getSnapshot().items[0]?.sessionIds).toEqual([sid('s1'), sid('s2')])

    api.onWorkspaceInsertSessionBefore = () => Promise.reject(new Error('reorder wire down'))
    const reorderThrow = manager.insertSessionBefore(wid('one'), sid('s2'), sid('s1'))
    expect(manager.getSnapshot().items[0]?.sessionIds).toEqual([sid('s2'), sid('s1')])
    await expect(reorderThrow).rejects.toThrow('reorder wire down')
    expect(manager.getSnapshot().items[0]?.sessionIds).toEqual([sid('s1'), sid('s2')])

    // Optimistic unarchive + rollback on error and throw.
    const unarchiveGate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceUnarchiveSession']>>>()
    api.onWorkspaceUnarchiveSession = () => unarchiveGate.promise
    const unarchiving = manager.unarchiveSession(sid('s-arch'))
    expect(manager.getSnapshot().archivedSessionIds).toEqual([])
    unarchiveGate.resolve(err({ code: 'internal', message: 'failed', details: {} }))
    await expect(unarchiving).resolves.toMatchObject({ ok: false })
    expect(manager.getSnapshot().archivedSessionIds).toEqual([sid('s-arch')])

    api.onWorkspaceUnarchiveSession = () => Promise.reject(new Error('unarchive wire down'))
    const unarchiveThrow = manager.unarchiveSession(sid('s-arch'))
    expect(manager.getSnapshot().archivedSessionIds).toEqual([])
    await expect(unarchiveThrow).rejects.toThrow('unarchive wire down')
    expect(manager.getSnapshot().archivedSessionIds).toEqual([sid('s-arch')])

    // Optimistic pin/unpin + rollback on error/throw + host push precedence.
    const pinGate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspacePinSession']>>>()
    api.onWorkspacePinSession = () => pinGate.promise
    const pinning = manager.pinSession(sid('s2'))
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([sid('s2'), sid('s1')])
    pinGate.resolve(err({ code: 'internal', message: 'pin failed', details: {} }))
    await expect(pinning).resolves.toMatchObject({ ok: false })
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([sid('s1')])

    api.onWorkspacePinSession = () => Promise.reject(new Error('pin wire down'))
    const pinThrow = manager.pinSession(sid('s2'))
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([sid('s2'), sid('s1')])
    await expect(pinThrow).rejects.toThrow('pin wire down')
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([sid('s1')])

    const unpinGate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceUnpinSession']>>>()
    api.onWorkspaceUnpinSession = () => unpinGate.promise
    const unpinning = manager.unpinSession(sid('s1'))
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([])
    unpinGate.resolve(err({ code: 'internal', message: 'unpin failed', details: {} }))
    await expect(unpinning).resolves.toMatchObject({ ok: false })
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([sid('s1')])

    api.onWorkspaceUnpinSession = () => Promise.reject(new Error('unpin wire down'))
    const unpinThrow = manager.unpinSession(sid('s1'))
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([])
    await expect(unpinThrow).rejects.toThrow('unpin wire down')
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([sid('s1')])

    // A pushed host/pinned-sessions-changed frame outranks an in-flight pin reply.
    const raceGate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspacePinSession']>>>()
    api.onWorkspacePinSession = () => raceGate.promise
    const racing = manager.pinSession(sid('s2'))
    manager.handleHostEnvelope({
      rpcId: 'pin-push' as never,
      payload: { type: 'host/pinned-sessions-changed', pinnedSessionIds: [sid('s3')] },
    } as never)
    raceGate.resolve(ok({ pinnedSessionIds: [sid('s2'), sid('s1')] }))
    await racing
    expect(manager.getSnapshot().pinnedSessionIds).toEqual([sid('s3')])
  })
})

describe('WorkspaceRuntime', () => {
  it('feeds readiness and recent-Workspace targeting without changing Host order', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [
        workspace('stable-first', [], '2026-01-03T00:00:00.000Z'),
        workspace('active', [sid('s-active')], '2026-01-01T00:00:00.000Z'),
      ] as never[],
    }))
    await workspaces.refresh()
    await Promise.resolve()
    expect(workspaces.list.getSnapshot()).toMatchObject({ baselinesReady: false, recentWorkspaceId: undefined })

    api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s-active'), updatedAt: Date.parse('2026-02-01'), running: false, blank: false }] as never[],
    }))
    await sessions.refresh()
    await Promise.resolve()
    await Promise.resolve()
    expect(workspaces.list.getSnapshot()).toMatchObject({
      baselinesReady: true,
      recentWorkspaceId: 'active',
    })
    expect(workspaces.list.getSnapshot().items.map(item => item.workspaceId)).toEqual(['stable-first', 'active'])
  })

  it('connectWorkspace reuses the workspace-member blank session and creates otherwise', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('alpha', [sid('s-blank')]), workspace('beta'), workspace('gamma')] as never[],
    }))
    api.onList = () => Promise.resolve(ok({
      items: [
        // Stray blank at alpha's path but NOT accounted under alpha (a CLI
        // session birthed at the host cwd), sorted before the member blank:
        // the scan must skip it and keep looking for a member hit.
        { sessionId: sid('s-stray-alpha'), updatedAt: 1, running: false, blank: true, cwd: '/w/alpha' },
        // Blank session parked in alpha (cwd == workspace path canon AND
        // accounted under alpha): the reuse hit.
        { sessionId: sid('s-blank'), updatedAt: 2, running: false, blank: true, cwd: '/w/alpha' },
        // Non-blank sibling in beta must never be reused.
        { sessionId: sid('s-active'), updatedAt: 3, running: false, blank: false, cwd: '/w/beta' },
        // Stray blank at gamma's path but NOT accounted under gamma (a CLI
        // session birthed at the host cwd): cwd alone must not hijack it —
        // reuse would open a session gamma cannot show, so New Session mints
        // a fresh accounted one instead.
        { sessionId: sid('s-stray'), updatedAt: 4, running: false, blank: true, cwd: '/w/gamma' },
      ] as never[],
    }))
    api.onCreate = payload => Promise.resolve(ok({
      sessionId: (payload as { sessionId?: SessionId }).sessionId ?? sid('s-unexpected'),
    }))
    await Promise.all([workspaces.refresh(), sessions.refresh()])
    await Promise.resolve()

    // Hit: same workspace → the parked member blank is explicitly adopted
    // after the earlier cwd-matching non-member stray is skipped.
    await expect(workspaces.connectWorkspace(wid('alpha'))).resolves.toBe('s-blank')
    expect(api.callsOf('session.create')).toEqual([{
      workspaceId: 'alpha', sessionId: 's-blank', reuseWorkspaceBlank: true,
    }])
    expect(sessions.list.getSnapshot().byId[sid('s-blank')]).toMatchObject({ workspaceId: wid('alpha') })
    // Retaining a returned identity needs no extra list-notifier flush.
    const reusedReference = sessions.retain(sid('s-blank'), { source: 'controllerOperation' })
    expect(reusedReference.binding.sessionId).toBe('s-blank')
    reusedReference.release()

    // Miss: beta has only a non-blank session → host create with workspaceId.
    api.onCreate = () => Promise.resolve(ok({ sessionId: sid('s-fresh') }))
    await expect(workspaces.connectWorkspace(wid('beta'))).resolves.toBe('s-fresh')
    const betaCreate = api.callsOf('session.create')[1]
    expect(betaCreate).toMatchObject({ workspaceId: 'beta' })
    expect(typeof callField(betaCreate, 'draftId')).toBe('string')
    expect(typeof callField(betaCreate, 'sessionId')).toBe('string')
    // The created identity has the same retention guarantee.
    const createdReference = sessions.retain(sid('s-fresh'), { source: 'controllerOperation' })
    expect(createdReference.binding.sessionId).toBe('s-fresh')
    createdReference.release()

    // Miss: the stray blank matches gamma's path but is not a gamma member →
    // never reused, a fresh accounted session is created instead.
    api.onCreate = () => Promise.resolve(ok({ sessionId: sid('s-fresh-3') }))
    await expect(workspaces.connectWorkspace(wid('gamma'))).resolves.toBe('s-fresh-3')
    const creates = api.callsOf('session.create')
    expect(creates[0]).toEqual({ workspaceId: 'alpha', sessionId: 's-blank', reuseWorkspaceBlank: true })
    expect(creates[1]).toMatchObject({ workspaceId: 'beta' })
    expect(creates[2]).toMatchObject({ workspaceId: 'gamma' })
    expect(typeof callField(creates[1], 'draftId')).toBe('string')
    expect(typeof callField(creates[1], 'sessionId')).toBe('string')
    expect(typeof callField(creates[2], 'draftId')).toBe('string')
    expect(typeof callField(creates[2], 'sessionId')).toBe('string')

    // Unknown workspace fails loud instead of silently creating in nowhere.
    await expect(workspaces.connectWorkspace(wid('ghost'))).rejects.toThrow(/unknown workspace ghost/)

    // An archived blank is never reused: no surface can show it, so New
    // Session mints a fresh one for alpha instead.
    await workspaces.archiveSession(sid('s-blank'))
    api.onCreate = () => Promise.resolve(ok({ sessionId: sid('s-fresh-2') }))
    await expect(workspaces.connectWorkspace(wid('alpha'))).resolves.toBe('s-fresh-2')
  })

  it.each([false, true])('connectWorkspace leaves recovered blanks unchanged with a parked reservation: %s', async (reserved) => {
    const storage = new Map<string, string>(reserved ? [['dsh.workspace.drafts.v1', JSON.stringify({
      alpha: { draftId: 'recovered-draft', sessionId: 's-blank', workspacePath: '/w/alpha' },
    })]] : [])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) },
    })
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { persistSelection: false })
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = async () => ok({ items: [workspace('alpha', [sid('s-blank')])] })
    api.onList = async () => ok({ items: [{ sessionId: sid('s-blank'), updatedAt: 1, running: false,
      blank: true, cwd: '/w/alpha', executionRestriction: 'recovery-read-only' }] })
    api.onCreate = async payload => ok({ sessionId: callField(payload, 'sessionId') as SessionId })
    try {
      await Promise.all([workspaces.refresh(), sessions.refresh()])
      const fresh = await workspaces.connectWorkspace(wid('alpha'))
      expect(fresh).not.toBe('s-blank')
      const calls = api.callsOf('session.create')
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ workspaceId: 'alpha', sessionId: fresh })
      const draftId = callField(calls[0], 'draftId')
      expect(typeof draftId).toBe('string')
      expect(draftId).not.toBe('recovered-draft')
      expect(sessions.list.getSnapshot().byId[sid('s-blank')]).toMatchObject({ executionRestriction: 'recovery-read-only' })
    } finally { await ctx.fiber.dispose(); vi.unstubAllGlobals() }
  })

  it('connectWorkspace forwards agentPreset on reuse and fresh arms', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('alpha', [sid('s-blank')]), workspace('beta')] as never[],
    }))
    api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s-blank'), updatedAt: 1, running: false, blank: true, cwd: '/w/alpha' }] as never[],
    }))
    api.onCreate = payload => Promise.resolve(ok({
      sessionId: (payload as { sessionId?: SessionId }).sessionId ?? sid('s-unexpected'),
    }))
    await Promise.all([workspaces.refresh(), sessions.refresh()])
    await Promise.resolve()

    // Reuse arm: the named preset rides the wire so the blank re-composes
    // under it rather than under its recorded composition.
    await expect(workspaces.connectWorkspace(wid('alpha'), { agentPreset: 'minimal' })).resolves.toBe('s-blank')
    expect(api.callsOf('session.create')[0]).toEqual({
      workspaceId: 'alpha', sessionId: 's-blank', reuseWorkspaceBlank: true, agentPreset: 'minimal',
    })

    // Fresh arm: same option reaches a newly minted session.
    await expect(workspaces.connectWorkspace(wid('beta'), { agentPreset: 'minimal' })).resolves.toBeTruthy()
    expect(api.callsOf('session.create')[1]).toMatchObject({ workspaceId: 'beta', agentPreset: 'minimal' })
  })

  it('connectWorkspace retries once without a preset the roster no longer declares', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('alpha')] as never[] }))
    api.onList = () => Promise.resolve(ok({ items: [] }))
    api.onCreate = payload => Promise.resolve(
      callField(payload, 'agentPreset') === undefined
        ? ok({ sessionId: sid('s-default') })
        : err<{ sessionId: SessionId }>({ code: 'agent-preset-not-found', message: 'gone', details: { agentPreset: 'gone', available: [] } }),
    )
    await Promise.all([workspaces.refresh(), sessions.refresh()])
    await Promise.resolve()

    await expect(workspaces.connectWorkspace(wid('alpha'), { agentPreset: 'gone' })).resolves.toBe('s-default')
    const creates = api.callsOf('session.create')
    expect(creates).toHaveLength(2)
    expect(callField(creates[0], 'agentPreset')).toBe('gone')
    expect(callField(creates[1], 'agentPreset')).toBeUndefined()
  })

  it('connectWorkspace re-pulls the session list when a named reuse candidate is declined', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('alpha', [sid('s-blank')])] as never[],
    }))
    api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s-blank'), updatedAt: 1, running: false, blank: true, cwd: '/w/alpha' }] as never[],
    }))
    // The host declines the stale blank and mints a fresh identity instead.
    api.onCreate = () => Promise.resolve(ok({ sessionId: sid('s-minted') }))
    await Promise.all([workspaces.refresh(), sessions.refresh()])
    await Promise.resolve()
    const baseline = api.callsOf('session.list').length

    await expect(workspaces.connectWorkspace(wid('alpha'))).resolves.toBe('s-minted')
    // The declined candidate may still read blank from cached metadata; the
    // authoritative pull reconciles its row before callers trust the tree.
    await vi.waitFor(() => { expect(api.callsOf('session.list').length).toBeGreaterThan(baseline) })
  })

  it('connects naming different presets do not join the same in-flight create', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('alpha')] as never[] }))
    api.onList = () => Promise.resolve(ok({ items: [] }))
    api.onCreate = payload => Promise.resolve(ok({
      sessionId: (payload as { sessionId?: SessionId }).sessionId ?? sid('s-unexpected'),
    }))
    await Promise.all([workspaces.refresh(), sessions.refresh()])
    await Promise.resolve()

    // Each request names the composition its conversation must run, so a
    // superseding connect always reaches the Host instead of silently joining
    // an attempt composed under another preset. Both reserve the Workspace's
    // one draft identity on the wire; the Host serializes adoption and
    // answers an incompatible second preset with its declared conflict.
    const [first, second] = await Promise.all([
      workspaces.connectWorkspace(wid('alpha'), { agentPreset: 'a' }),
      workspaces.connectWorkspace(wid('alpha'), { agentPreset: 'b' }),
    ])
    const creates = api.callsOf('session.create')
    expect(creates).toHaveLength(2)
    expect(callField(creates[0], 'agentPreset')).toBe('a')
    expect(callField(creates[1], 'agentPreset')).toBe('b')
    expect(first).toBe(second)
  })

  it('openWorkspace selects the newest visible history and ignores blank, archived, and subagent rows', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('alpha', [
        sid('s-old'), sid('s-blank'), sid('s-newest'), sid('s-child'), sid('s-archived'),
      ])] as never[],
      archivedSessionIds: [sid('s-archived')],
    }) as never)
    api.onList = () => Promise.resolve(ok({ items: [
      { sessionId: sid('s-old'), updatedAt: 4, running: false, blank: false, cwd: '/w/alpha' },
      { sessionId: sid('s-blank'), updatedAt: 10, running: false, blank: true, cwd: '/w/alpha' },
      { sessionId: sid('s-newest'), updatedAt: 9, running: false, blank: false, cwd: '/w/alpha' },
      { sessionId: sid('s-child'), updatedAt: 12, running: false, blank: false, origin: 'subagent', cwd: '/w/alpha' },
      { sessionId: sid('s-archived'), updatedAt: 11, running: false, blank: false, cwd: '/w/alpha' },
    ] as never[] }))
    await Promise.all([workspaces.refresh(), sessions.refresh()])
    await Promise.resolve()

    const sessionListCalls = api.callsOf('session.list').length
    await expect(workspaces.openWorkspace(wid('alpha'))).resolves.toBe('s-newest')
    expect(api.callsOf('session.create')).toEqual([])
    expect(api.callsOf('session.list')).toHaveLength(sessionListCalls)
    sessions.open(sid('s-newest'))
    expect(sessions.list.getSnapshot().current).toBe('s-newest')
  })

  it('prepares create options before reusing blanks and skips plugin-incompatible candidates', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [
        workspace('alpha', [sid('s-project'), sid('s-private')]),
        workspace('beta', [sid('s-beta-project')]),
      ] as never[],
    }))
    api.onList = () => Promise.resolve(ok({
      items: [
        { sessionId: sid('s-project'), updatedAt: 3, running: false, blank: true, cwd: '/w/alpha' },
        { sessionId: sid('s-private'), updatedAt: 2, running: false, blank: true, cwd: '/w/alpha' },
        { sessionId: sid('s-beta-project'), updatedAt: 1, running: false, blank: true, cwd: '/w/beta' },
      ] as never[],
    }))
    ctx.on('sessions/prepare-create', async (_options, next) => ({
      ...await next(),
      visibility: 'private',
    }))
    const checked: string[] = []
    ctx.on('sessions/confirm-blank-reuse', async (request, next) => {
      const reusable = await next()
      checked.push(`${request.sessionId}:${String(request.options.visibility)}`)
      return reusable && request.sessionId === sid('s-private')
    })
    api.onCreate = payload => Promise.resolve(ok({
      sessionId: (payload as { sessionId?: SessionId }).sessionId ?? sid('s-unexpected'),
    }))
    await Promise.all([workspaces.refresh(), sessions.refresh()])
    await Promise.resolve()

    await expect(workspaces.connectWorkspace(wid('alpha'))).resolves.toBe('s-private')
    expect(checked).toEqual(['s-project:private', 's-private:private'])
    expect(api.callsOf('session.create')).toEqual([{
      workspaceId: 'alpha',
      sessionId: 's-private',
      visibility: 'private',
      reuseWorkspaceBlank: true,
    }])

    api.onCreate = () => Promise.resolve(ok({ sessionId: sid('s-beta-private') }))
    await expect(workspaces.connectWorkspace(wid('beta'))).resolves.toBe('s-beta-private')
    const privateCreates = api.callsOf('session.create')
    expect(privateCreates[0]).toEqual({
      workspaceId: 'alpha', sessionId: 's-private', visibility: 'private', reuseWorkspaceBlank: true,
    })
    expect(privateCreates[1]).toMatchObject({ workspaceId: 'beta', visibility: 'private' })
    expect(typeof callField(privateCreates[1], 'draftId')).toBe('string')
    expect(typeof callField(privateCreates[1], 'sessionId')).toBe('string')
  })

  it('runs create rejection before returning an otherwise reusable blank', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('alpha', [sid('s-blank')])] as never[],
    }))
    api.onList = () => Promise.resolve(ok({
      items: [
        { sessionId: sid('s-blank'), updatedAt: 1, running: false, blank: true, cwd: '/w/alpha' },
      ] as never[],
    }))
    ctx.on('sessions/prepare-create', async (_options, next) => {
      await next()
      throw new Error('read-only project members cannot create sessions')
    })
    await Promise.all([workspaces.refresh(), sessions.refresh()])
    await Promise.resolve()

    await expect(workspaces.connectWorkspace(wid('alpha'))).rejects.toThrow('read-only project members')
    expect(api.callsOf('session.create')).toEqual([])
  })

  it('a rejected first prompt keeps the blank session eligible for connectWorkspace reuse', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('alpha', [sid('s-blank')])] as never[] }))
    api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s-blank'), updatedAt: 2, running: false, blank: true, cwd: '/w/alpha' }] as never[],
    }))
    api.onCreate = payload => Promise.resolve(ok({
      sessionId: (payload as { sessionId?: SessionId }).sessionId ?? sid('s-unexpected'),
    }))
    await Promise.all([workspaces.refresh(), sessions.refresh()])
    await Promise.resolve()
    sessions.open(sid('s-blank'))
    const session = sessions.binding(sid('s-blank'))!.session
    api.onPrompt = () => Promise.resolve(err({ code: 'internal', message: 'agent busy', details: {} }) as never)
    await session.prompt([{ type: 'text', text: 'hi' }], 'queue')
    await Promise.resolve()
    // Failure leaves blank intact, so the same session is still the reuse hit.
    await expect(workspaces.connectWorkspace(wid('alpha'))).resolves.toBe('s-blank')
    expect(api.callsOf('session.create')).toEqual([{
      workspaceId: 'alpha', sessionId: 's-blank', reuseWorkspaceBlank: true,
    }])
  })

  it('returns created Workspaces and preserves Host business errors', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceCreate = () => Promise.resolve(ok({
      workspace: { ...workspace('picked'), path: '/w/alpha', title: 'alpha' }, created: true,
    }))
    await expect(workspaces.create({ path: '/w/alpha' })).resolves.toMatchObject({ workspaceId: 'picked' })
    expect(workspaces.list.getSnapshot().items[0]).toMatchObject({ path: '/w/alpha', title: 'alpha' })
    expect(api.callsOf('workspace.create')).toEqual([{ path: '/w/alpha' }])
    api.onWorkspaceCreate = () => Promise.resolve(err({
      code: 'workspace-invalid-path', message: 'missing', details: { path: '/missing' },
    }))
    const rejected = workspaces.create({ path: '/missing' })
    await expect(rejected).rejects.toThrow(/workspace-invalid-path: missing/)
    await expect(rejected).rejects.toBeInstanceOf(WorkspaceCreateError)
  })

  it('passes native directory selection and cancellation through without local state', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onPickDirectory = () => Promise.resolve(ok({ path: '/w/alpha' }))
    await expect(workspaces.pickDirectory()).resolves.toBe('/w/alpha')
    api.onPickDirectory = () => Promise.resolve(ok({ path: null }))
    await expect(workspaces.pickDirectory()).resolves.toBeNull()
    expect(api.callsOf('host.pickDirectory')).toEqual([{}, {}])
    api.onPickDirectory = () => Promise.resolve(err({ code: 'internal', message: 'no chooser', details: {} }))
    await expect(workspaces.pickDirectory()).rejects.toThrow(/no chooser/)
  })

  it('passes listings and creation through the browse wire, wrapping business failures', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const workspaces = new WorkspaceRuntime(ctx, api, new SessionRuntime(ctx, api, fakeRemote(api)))
    const listing = { path: '/home/u', home: '/home/u', crumbs: [{ name: '/', path: '/', hidden: false }], entries: [{ name: 'p', path: '/home/u/p', hidden: false }], truncated: false }
    api.onListDirectory = () => Promise.resolve(ok(listing))
    await expect(workspaces.listDirectory()).resolves.toEqual(listing)
    await expect(workspaces.listDirectory('/home/u')).resolves.toEqual(listing)
    // The optional path is omitted from the payload, not sent as undefined.
    expect(api.callsOf('host.listDirectory')).toEqual([{}, { path: '/home/u' }])
    api.onListDirectory = () => Promise.resolve(err({ code: 'directory-unreadable', message: 'denied', details: { path: '/x' } }))
    const listFailure = workspaces.listDirectory('/x')
    await expect(listFailure).rejects.toBeInstanceOf(DirectoryBrowseError)
    await expect(listFailure).rejects.toMatchObject({ rpcError: { code: 'directory-unreadable' } })

    await expect(workspaces.createDirectory('/home/u', 'fresh')).resolves.toBe('/home/fake/new')
    expect(api.callsOf('host.createDirectory')).toEqual([{ path: '/home/u', name: 'fresh' }])
    api.onCreateDirectory = () => Promise.resolve(err({ code: 'directory-exists', message: 'taken', details: { path: '/home/u/fresh' } }))
    await expect(workspaces.createDirectory('/home/u', 'fresh')).rejects.toMatchObject({ rpcError: { code: 'directory-exists' } })
  })

  it('opens a filesystem path through the host without local state', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    await expect(workspaces.openPath('/w/alpha/a.ts')).resolves.toBeUndefined()
    await workspaces.openPath('/w/alpha/a.ts', null, 'reveal')
    expect(api.callsOf('host.openPath')).toEqual([{ path: '/w/alpha/a.ts' }, { path: '/w/alpha/a.ts', action: 'reveal' }])
    api.onOpenPath = () => Promise.resolve(err({ code: 'internal', message: 'boom', details: {} }))
    await expect(workspaces.openPath('/missing')).rejects.toThrow(/path open failed/)
  })

  it('deletes a Workspace or preserves it when the Host rejects deletion', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('alpha')] as never[] }))
    await workspaces.refresh()
    await expect(workspaces.delete(wid('alpha'))).resolves.toBeUndefined()
    expect(workspaces.list.getSnapshot().items).toEqual([])

    api.onWorkspaceDelete = () => Promise.resolve(err({
      code: 'workspace-not-found', message: 'gone', details: { workspaceId: 'ghost' },
    }))
    await expect(workspaces.delete(wid('ghost'))).rejects.toThrow(/workspace-not-found: gone/)
  })

  it('moves a Workspace through the durable order RPC and surfaces Host rejection', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const workspaces = new WorkspaceRuntime(ctx, api, new SessionRuntime(ctx, api, fakeRemote(api)))
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('one'), workspace('two')] as never[],
    }))
    await workspaces.refresh()
    api.onWorkspaceInsertBefore = () => Promise.resolve(ok({
      workspaceIds: [wid('two'), wid('one')],
    }))
    await expect(workspaces.insertBefore(wid('two'), wid('one'))).resolves.toBeUndefined()
    expect(api.callsOf('workspace.insertBefore')).toEqual([{
      workspaceId: 'two', beforeWorkspaceId: 'one',
    }])
    expect(workspaces.list.getSnapshot().items.map(item => item.workspaceId)).toEqual(['two', 'one'])

    api.onWorkspaceInsertBefore = () => Promise.resolve(err({
      code: 'workspace-not-found', message: 'gone', details: { workspaceId: 'ghost' },
    }))
    await expect(workspaces.insertBefore(wid('ghost'))).rejects.toThrow(/workspace-not-found: gone/)
  })

  it('targets New Session at explicit, current-session, then recent Workspaces and clears with none', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [
        workspace('current-home', [sid('current')]),
        workspace('recent-home', [sid('recent')]),
      ] as never[],
    }))
    api.onList = () => Promise.resolve(ok({ items: [
      { sessionId: sid('current'), updatedAt: 1, running: false, blank: false },
      { sessionId: sid('recent'), updatedAt: 2, running: false, blank: false },
    ] as never[] }))
    await Promise.all([workspaces.refresh(), sessions.refresh()])
    await Promise.resolve()
    sessions.open(sid('current'))
    const create = vi.spyOn(sessions, 'create').mockReturnValue(new Promise<SessionId>(() => {}))

    workspaces.startSession(wid('recent-home'))
    await Promise.resolve()
    expect(create).toHaveBeenLastCalledWith({ workspaceId: wid('recent-home') })

    workspaces.startSession()
    await Promise.resolve()
    expect(create).toHaveBeenLastCalledWith({ workspaceId: wid('current-home') })

    sessions.clear()
    workspaces.startSession()
    await Promise.resolve()
    // The recent-Workspace target joins the still-pending fresh create for
    // it rather than issuing a second request.
    expect(create).toHaveBeenCalledTimes(2)

    const emptyCtx = new Context()
    const emptyApi = new FakeApiClient()
    const emptySessions = new SessionRuntime(emptyCtx, emptyApi, fakeRemote())
    const emptyWorkspaces = new WorkspaceRuntime(emptyCtx, emptyApi, emptySessions)
    const clear = vi.spyOn(emptySessions, 'clear')
    emptyWorkspaces.startSession()
    expect(clear).toHaveBeenCalledOnce()
  })

  it.each(['select', 'clear', 'newer-request'] as const)('a late New Session result cannot supersede %s', async (action) => {
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { persistSelection: false })
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('target')] as never[] }))
    api.onList = () => Promise.resolve(ok({ items: ['old', 'late', 'new'].map(id => ({
      sessionId: sid(id), updatedAt: 1, running: false, blank: false,
    })) }))
    try {
      await Promise.all([workspaces.refresh(), sessions.refresh()])
      sessions.open(sid('old'))
      const creating = deferred<Awaited<ReturnType<FakeApiClient['onCreate']>>>()
      api.onCreate = () => creating.promise
      workspaces.startSession(wid('target'))
      expect(sessions.list.getSnapshot().navigationBlockedSessionId).toBe(sid('old'))
      expect(sessions.list.getSnapshot().current).toBe(sid('old'))
      await vi.waitFor(() => { expect(api.callsOf('session.create')).toHaveLength(1) })
      if (action === 'select') sessions.open(sid('new'))
      else if (action === 'clear') sessions.clear()
      else {
        // A draft-prepared start is the other connect arm: it does not join
        // the pending bare create, and its commit supersedes it.
        api.onCreate = () => Promise.resolve(ok({ sessionId: sid('new') }))
        workspaces.startSession(wid('target'), { prompt: 'second take' })
        await vi.waitFor(() => { expect(sessions.list.getSnapshot().current).toBe(sid('new')) })
      }
      creating.resolve(ok({ sessionId: sid('late') }))
      await creating.promise
      await Promise.resolve()
      await vi.waitFor(() => { expect(sessions.list.getSnapshot().current).toBe(action === 'clear' ? undefined : sid('new')) })
      expect(sessions.binding(sid('late'))).toBeUndefined()
      expect(sessions.list.getSnapshot().navigationBlockedSessionId).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses a blank draft Workspace hint when Host membership is still pending', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('hinted', []), workspace('recent', [], '2026-02-01T00:00:00.000Z')] as never[],
    }))
    api.onList = () => Promise.resolve(ok({
      items: [{
        sessionId: sid('draft'), updatedAt: 1, running: false, blank: true,
      }] as never[],
    }))
    await Promise.all([workspaces.refresh(), sessions.refresh()])
    api.onCreate = () => Promise.resolve(ok({ sessionId: sid('draft') }))
    await sessions.create({
      workspaceId: wid('hinted'), sessionId: sid('draft'), draftId: 'draft-hinted' as never,
    })
    sessions.open(sid('draft'))
    // The local hint is supplied by the draft reservation and does not imply
    // Host membership in the Workspace view.
    expect(sessions.list.getSnapshot().byId[sid('draft')]).toMatchObject({ workspaceId: wid('hinted') })
    const hanging = deferred<Awaited<ReturnType<FakeApiClient['onCreate']>>>()
    api.onCreate = () => hanging.promise
    workspaces.startSession()
    await vi.waitFor(() => {
      // The bare arm asks the Host to mint a fresh Session in the hinted
      // Workspace — no preallocated identity or reuse flag rides the wire.
      expect(api.callsOf('session.create')).toEqual([
        { workspaceId: 'hinted', sessionId: 'draft', draftId: 'draft-hinted' },
        { workspaceId: 'hinted' },
      ])
    })
  })

  it('emits draft-initialize for the retained Session once navigation commits', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('target')] as never[] }))
    api.onList = () => Promise.resolve(ok({ items: [{ sessionId: sid('blank'), updatedAt: 1, running: false, blank: true }] as never[] }))
    const events: Array<{ sessionId: string; prompt?: string; clearPreviousDraft?: boolean }> = []
    ctx.on('conversation/draft-initialize', (payload) => { events.push(payload) })
    try {
      await Promise.all([workspaces.refresh(), sessions.refresh()])
      const connect = vi.spyOn(workspaces, 'connectWorkspace').mockResolvedValue(sid('blank'))
      workspaces.startSession(wid('target'), { prompt: 'seed the composer' })
      await vi.waitFor(() => { expect(sessions.list.getSnapshot().current).toBe(sid('blank')) })
      expect(connect).toHaveBeenCalledWith(wid('target'))
      expect(events).toEqual([{ sessionId: sid('blank'), prompt: 'seed the composer' }])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('emits no draft-initialize without options or after a superseded navigation', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { persistSelection: false })
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('target')] as never[] }))
    api.onList = () => Promise.resolve(ok({ items: ['old', 'stale', 'new'].map(id => ({
      sessionId: sid(id), updatedAt: 1, running: false, blank: false,
    })) }))
    const events: Array<{ sessionId: string }> = []
    ctx.on('conversation/draft-initialize', (payload) => { events.push(payload) })
    try {
      await Promise.all([workspaces.refresh(), sessions.refresh()])
      sessions.open(sid('old'))
      const pending = deferred<SessionId>()
      vi.spyOn(workspaces, 'connectWorkspace').mockReturnValue(pending.promise)
      workspaces.startSession(wid('target'), { prompt: 'stale write' })
      sessions.open(sid('new'))
      pending.resolve(sid('stale'))
      await pending.promise
      await Promise.resolve()
      expect(events).toEqual([])

      workspaces.startSession(wid('target'), { prompt: 'late', clearPreviousDraft: true })
      await vi.waitFor(() => { expect(sessions.list.getSnapshot().current).toBe(sid('stale')) })
      expect(events).toEqual([{ sessionId: sid('stale'), prompt: 'late', clearPreviousDraft: true }])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('routes a rejected start to the options onFailure observer', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('target')] as never[] }))
    api.onList = () => Promise.resolve(ok({ items: [{ sessionId: sid('old'), updatedAt: 1, running: false, blank: false }] }))
    const onFailure = vi.fn()
    try {
      await Promise.all([workspaces.refresh(), sessions.refresh()])
      sessions.open(sid('old'))
      api.onCreate = () => Promise.resolve(err({ code: 'internal', message: 'connect refused', details: {} }))
      workspaces.startSession(wid('target'), { onFailure })
      await vi.waitFor(() => { expect(onFailure).toHaveBeenCalledOnce() })
      // The bare start rides the fresh arm — no reuse candidate or draft
      // reservation rides the wire.
      expect(api.callsOf('session.create')).toEqual([{ workspaceId: 'target' }])
      expect(sessions.list.getSnapshot().current).toBe(sid('old'))
      expect(sessions.list.getSnapshot().navigationBlockedSessionId).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('bare startSession mints a fresh Session past the member blank and the parked reservation', async () => {
    const storage = new Map<string, string>([['dsh.workspace.drafts.v1', JSON.stringify({
      // An outstanding draft reservation is the draft arm's pending Session,
      // never a bare New Session's: it may still carry an earlier preset.
      alpha: { draftId: 'draft-parked', sessionId: 's-parked', workspacePath: '/w/alpha' },
    })]])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) },
    })
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { persistSelection: false })
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('alpha', [sid('s-blank')])] as never[],
    }))
    api.onList = () => Promise.resolve(ok({ items: [
      { sessionId: sid('s-blank'), updatedAt: 1, running: false, blank: true, cwd: '/w/alpha' },
    ] as never[] }))
    try {
      await Promise.all([workspaces.refresh(), sessions.refresh()])
      api.onCreate = () => Promise.resolve(ok({ sessionId: sid('s-fresh') }))
      workspaces.startSession(wid('alpha'))
      await vi.waitFor(() => { expect(sessions.list.getSnapshot().current).toBe('s-fresh') })
      // Neither the member blank nor the reserved draft identity is offered:
      // the Host mints and composes a fresh Session+Agent itself.
      expect(api.callsOf('session.create')).toEqual([{ workspaceId: 'alpha' }])
      expect(JSON.parse(storage.get('dsh.workspace.drafts.v1')!)).toMatchObject({
        alpha: { draftId: 'draft-parked', sessionId: 's-parked' },
      })

      // A settled fresh create never satisfies a later bare call.
      api.onCreate = () => Promise.resolve(ok({ sessionId: sid('s-next') }))
      workspaces.startSession(wid('alpha'))
      await vi.waitFor(() => { expect(sessions.list.getSnapshot().current).toBe('s-next') })
      expect(api.callsOf('session.create')).toEqual([{ workspaceId: 'alpha' }, { workspaceId: 'alpha' }])
    } finally {
      await ctx.fiber.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('draft-preparation startSession keeps member-blank reuse and reservation adoption', async () => {
    const storage = new Map<string, string>([['dsh.workspace.drafts.v1', JSON.stringify({
      alpha: { draftId: 'draft-parked', sessionId: 's-parked', workspacePath: '/w/alpha' },
      beta: { draftId: 'draft-beta', sessionId: 's-beta-parked', workspacePath: '/w/beta' },
    })]])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) },
    })
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { persistSelection: false })
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('alpha', [sid('s-blank')]), workspace('beta')] as never[],
    }))
    api.onList = () => Promise.resolve(ok({ items: [
      { sessionId: sid('s-blank'), updatedAt: 1, running: false, blank: true, cwd: '/w/alpha' },
    ] as never[] }))
    api.onCreate = payload => Promise.resolve(ok({
      sessionId: (payload as { sessionId?: SessionId }).sessionId ?? sid('s-unexpected'),
    }))
    try {
      await Promise.all([workspaces.refresh(), sessions.refresh()])
      workspaces.startSession(wid('alpha'), { prompt: 'seeded' })
      await vi.waitFor(() => { expect(sessions.list.getSnapshot().current).toBe('s-blank') })
      expect(api.callsOf('session.create')).toEqual([{
        workspaceId: 'alpha', sessionId: 's-blank', reuseWorkspaceBlank: true,
      }])
      // Landing on a real member retires the reservation.
      expect(JSON.parse(storage.get('dsh.workspace.drafts.v1')!)).toEqual({
        beta: { draftId: 'draft-beta', sessionId: 's-beta-parked', workspacePath: '/w/beta' },
      })

      // With no eligible member the draft arm adopts the parked reservation,
      // so the prompt lands on the Workspace's own pending draft identity.
      workspaces.startSession(wid('beta'), { prompt: 'carry over' })
      await vi.waitFor(() => { expect(sessions.list.getSnapshot().current).toBe('s-beta-parked') })
      expect(api.callsOf('session.create')[1]).toEqual({
        workspaceId: 'beta', sessionId: 's-beta-parked', draftId: 'draft-beta',
      })
    } finally {
      await ctx.fiber.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('coalesces bare New Session calls only within the fresh arm', async () => {
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { persistSelection: false })
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('alpha', [sid('s-blank')])] as never[],
    }))
    api.onList = () => Promise.resolve(ok({ items: [
      { sessionId: sid('s-blank'), updatedAt: 1, running: false, blank: true, cwd: '/w/alpha' },
    ] as never[] }))
    try {
      await Promise.all([workspaces.refresh(), sessions.refresh()])
      const fresh = deferred<Awaited<ReturnType<FakeApiClient['onCreate']>>>()
      const reuse = deferred<Awaited<ReturnType<FakeApiClient['onCreate']>>>()
      let calls = 0
      api.onCreate = () => (calls++ === 0 ? fresh.promise : reuse.promise)

      workspaces.startSession(wid('alpha'))
      workspaces.startSession(wid('alpha'))
      await vi.waitFor(() => { expect(api.callsOf('session.create')).toHaveLength(1) })

      // A workspace reconnect cannot ride the fresh create: its contract is
      // member-blank reuse, which the fresh attempt never attempts.
      const reconnect = workspaces.connectWorkspace(wid('alpha'))
      await vi.waitFor(() => { expect(api.callsOf('session.create')).toHaveLength(2) })
      expect(api.callsOf('session.create')[0]).toEqual({ workspaceId: 'alpha' })
      expect(api.callsOf('session.create')[1]).toEqual({
        workspaceId: 'alpha', sessionId: 's-blank', reuseWorkspaceBlank: true,
      })
      reuse.resolve(ok({ sessionId: sid('s-blank') }))
      await expect(reconnect).resolves.toBe('s-blank')

      fresh.resolve(ok({ sessionId: sid('s-fresh') }))
      await vi.waitFor(() => { expect(sessions.list.getSnapshot().current).toBe('s-fresh') })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('archives a session, projects the set from the response, list, and frame, and clears only the current one', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onList = () => Promise.resolve(ok({
      items: [
        { sessionId: sid('s-open'), updatedAt: 2, running: false, blank: false },
        { sessionId: sid('s-idle'), updatedAt: 1, running: false, blank: false },
      ],
    }) as never)
    await sessions.refresh()
    sessions.open(sid('s-open'))

    // Archiving a non-current session installs the unary echo and keeps the selection.
    await expect(workspaces.archiveSession(sid('s-idle'))).resolves.toBeUndefined()
    expect(api.callsOf('workspace.archiveSession')).toEqual([{ sessionId: 's-idle' }])
    expect(workspaces.list.getSnapshot().archivedSessionIds).toEqual(['s-idle'])
    expect(sessions.list.getSnapshot().current).toBe('s-open')

    // Archiving the current session clears it into the New Session view state.
    api.onWorkspaceArchiveSession = () => Promise.resolve(ok({ archivedSessionIds: [sid('s-idle'), sid('s-open')] }))
    await workspaces.archiveSession(sid('s-open'))
    expect(workspaces.list.getSnapshot().archivedSessionIds).toEqual(['s-idle', 's-open'])
    expect(sessions.list.getSnapshot().current).toBeUndefined()

    // A Host failure leaves the set and the selection untouched.
    api.onWorkspaceArchiveSession = () => Promise.resolve(err({
      code: 'session-not-found', message: 'no session ghost', details: { sessionId: sid('ghost') },
    }))
    await expect(workspaces.archiveSession(sid('ghost'))).rejects.toThrow(/session-not-found/)
    expect(workspaces.list.getSnapshot().archivedSessionIds).toEqual(['s-idle', 's-open'])

    // A late, shorter frame is stale because archive membership is append-only;
    // it must not make the second archived row visible again.
    workspaces.handleHostEnvelope({
      rpcId: 'frame' as never,
      payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [sid('s-idle')] },
    } as never)
    // Frame installs ride the notifier's microtask batch before projecting.
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(workspaces.list.getSnapshot().archivedSessionIds).toEqual(['s-idle', 's-open'])
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [], archivedSessionIds: [sid('s-open')] }) as never)
    await workspaces.refresh()
    expect(workspaces.list.getSnapshot().archivedSessionIds).toEqual(['s-idle', 's-open'])
  })

  it('unarchives a session through the wire and installs the smaller echoed set', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onList = () => Promise.resolve(ok({
      items: [
        { sessionId: sid('s-arch'), updatedAt: 1, running: false, blank: false },
        { sessionId: sid('s-live'), updatedAt: 2, running: false, blank: false },
      ],
    }) as never)
    await sessions.refresh()

    api.onWorkspaceArchiveSession = () => Promise.resolve(ok({
      archivedSessionIds: [sid('s-arch')], archiveRevision: 1,
    }))
    await workspaces.archiveSession(sid('s-arch'))
    expect(workspaces.list.getSnapshot().archivedSessionIds).toEqual(['s-arch'])

    // The versioned echo replaces rather than merges: the restored id leaves
    // the set even though merge semantics would union it back in.
    api.onWorkspaceUnarchiveSession = () => Promise.resolve(ok({
      archivedSessionIds: [], archiveRevision: 2,
    }))
    await expect(workspaces.unarchiveSession(sid('s-arch'))).resolves.toBeUndefined()
    expect(api.callsOf('workspace.unarchiveSession')).toEqual([{ sessionId: 's-arch' }])
    expect(workspaces.list.getSnapshot().archivedSessionIds).toEqual([])

    // A Host failure leaves the set untouched and surfaces as a rejection.
    api.onWorkspaceArchiveSession = () => Promise.resolve(ok({
      archivedSessionIds: [sid('s-live')], archiveRevision: 3,
    }))
    await workspaces.archiveSession(sid('s-live'))
    api.onWorkspaceUnarchiveSession = () => Promise.resolve(err({
      code: 'collaboration-forbidden', message: 'denied',
      details: { action: 'write' as const, reason: 'forbidden' as const },
    }))
    await expect(workspaces.unarchiveSession(sid('s-live'))).rejects.toThrow(/session unarchive failed: collaboration-forbidden/)
    expect(workspaces.list.getSnapshot().archivedSessionIds).toEqual(['s-live'])
  })

  it('clears a current archived by a remote frame and shields the set from a stale in-flight baseline', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s-open'), updatedAt: 1, running: false, blank: false }],
    }) as never)
    await sessions.refresh()
    sessions.open(sid('s-open'))

    // A stale baseline is in flight (older, empty set) when another tab's
    // archive frame lands: the frame clears the current selection and its
    // set survives the baseline's later resolution.
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    api.onWorkspaceList = () => gate.promise
    const hydration = workspaces.refresh()
    workspaces.handleHostEnvelope({
      rpcId: 'frame' as never,
      payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [sid('s-open')] },
    } as never)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(sessions.list.getSnapshot().current).toBeUndefined()
    gate.resolve(ok({ items: [], archivedSessionIds: [] }))
    await hydration
    expect(workspaces.list.getSnapshot().archivedSessionIds).toEqual(['s-open'])
    // A later baseline cannot clear an append-only archive membership either.
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [], archivedSessionIds: [] }) as never)
    await workspaces.refresh()
    expect(workspaces.list.getSnapshot().archivedSessionIds).toEqual(['s-open'])
  })

  it('pins and unpins a session, projects the echoed set, and drops a pin on archive', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('ws', [sid('s-one'), sid('s-two')])] as never[],
      pinnedSessionIds: [sid('s-one')],
    }) as never)
    await workspaces.refresh()
    expect(workspaces.list.getSnapshot().pinnedSessionIds).toEqual(['s-one'])

    // The unary echo carries the complete Host pin order: pinning a second
    // session fronts it instead of appending locally.
    api.onWorkspacePinSession = () => Promise.resolve(ok({ pinnedSessionIds: [sid('s-two'), sid('s-one')] }))
    await expect(workspaces.pinSession(sid('s-two'))).resolves.toBeUndefined()
    expect(api.callsOf('workspace.pinSession')).toEqual([{ sessionId: 's-two' }])
    expect(workspaces.list.getSnapshot().pinnedSessionIds).toEqual(['s-two', 's-one'])

    api.onWorkspaceUnpinSession = () => Promise.resolve(ok({ pinnedSessionIds: [sid('s-one')] }))
    await expect(workspaces.unpinSession(sid('s-two'))).resolves.toBeUndefined()
    expect(api.callsOf('workspace.unpinSession')).toEqual([{ sessionId: 's-two' }])
    expect(workspaces.list.getSnapshot().pinnedSessionIds).toEqual(['s-one'])

    // A Host failure leaves the set untouched and surfaces as a rejection.
    api.onWorkspacePinSession = () => Promise.resolve(err({
      code: 'session-archived', message: 'archived rows cannot pin', details: { sessionId: sid('s-one') },
    }))
    await expect(workspaces.pinSession(sid('s-one'))).rejects.toThrow(/session pin failed: session-archived/)
    api.onWorkspaceUnpinSession = () => Promise.resolve(err({
      code: 'internal', message: 'write failed', details: {},
    }))
    await expect(workspaces.unpinSession(sid('s-one'))).rejects.toThrow(/session unpin failed: internal/)
    expect(workspaces.list.getSnapshot().pinnedSessionIds).toEqual(['s-one'])

    // Archiving a pinned session drops its pin in the same durable write.
    api.onWorkspaceArchiveSession = () => Promise.resolve(ok({ archivedSessionIds: [sid('s-one')] }))
    await workspaces.archiveSession(sid('s-one'))
    expect(workspaces.list.getSnapshot().pinnedSessionIds).toEqual([])
    expect(workspaces.list.getSnapshot().archivedSessionIds).toEqual(['s-one'])
  })

  it('keeps the newest Host pin set when replies, frames, and baselines race', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [] }) as never)
    await workspaces.refresh()

    // Two overlapping pin writes: only the latest reply installs.
    const first = deferred<Awaited<ReturnType<FakeApiClient['onWorkspacePinSession']>>>()
    api.onWorkspacePinSession = () => first.promise
    const stale = workspaces.pinSession(sid('s-stale'))
    api.onWorkspacePinSession = () => Promise.resolve(ok({ pinnedSessionIds: [sid('s-fresh')] }))
    await workspaces.pinSession(sid('s-fresh'))
    first.resolve(ok({ pinnedSessionIds: [sid('s-stale')] }))
    await stale
    expect(workspaces.list.getSnapshot().pinnedSessionIds).toEqual(['s-fresh'])

    // A pushed pin frame outranks an in-flight unpin reply.
    const unpinGate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceUnpinSession']>>>()
    api.onWorkspaceUnpinSession = () => unpinGate.promise
    const inert = workspaces.unpinSession(sid('s-fresh'))
    workspaces.handleHostEnvelope({
      rpcId: 'frame' as never,
      payload: { type: 'host/pinned-sessions-changed', pinnedSessionIds: [sid('s-remote')] },
    } as never)
    // Frame installs ride the notifier's microtask batch before projecting.
    await new Promise(resolve => setTimeout(resolve, 0))
    unpinGate.resolve(ok({ pinnedSessionIds: [] }))
    await inert
    expect(workspaces.list.getSnapshot().pinnedSessionIds).toEqual(['s-remote'])

    // A refresh baseline outranks an in-flight pin reply.
    const pinGate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspacePinSession']>>>()
    api.onWorkspacePinSession = () => pinGate.promise
    const superseded = workspaces.pinSession(sid('s-remote-2'))
    api.onWorkspaceList = () => Promise.resolve(ok({
      items: [] as never[], pinnedSessionIds: [sid('s-baseline')],
    }) as never)
    await workspaces.refresh()
    expect(workspaces.list.getSnapshot().pinnedSessionIds).toEqual(['s-baseline'])
    pinGate.resolve(ok({ pinnedSessionIds: [sid('s-remote-2'), sid('s-baseline')] }))
    await superseded
    expect(workspaces.list.getSnapshot().pinnedSessionIds).toEqual(['s-baseline'])
  })
})

describe('startInitialSelection', () => {
  function bench() {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote(api))
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    return { api, sessions, workspaces, ctx }
  }

  it('reports initial selection pending through both baselines and the held historical open', async () => {
    const b = bench()
    const history = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    b.api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('recent', [sid('s-history')])] as never[] }))
    b.api.onList = () => Promise.resolve(ok({ items: [
      { sessionId: sid('s-history'), updatedAt: 3, running: false, blank: false, cwd: '/w/recent' },
    ] as never[] }))
    b.api.onHistory = () => history.promise
    const stop = b.workspaces.startInitialSelection()
    try {
      expect(b.workspaces.list.getSnapshot()).toMatchObject({ initialSelectionPending: true })
      await b.workspaces.refresh()
      expect(b.workspaces.list.getSnapshot()).toMatchObject({ initialSelectionPending: true })
      await b.sessions.refresh()
      await vi.waitFor(() => { expect(b.api.callsOf('session.history')).toHaveLength(1) })
      expect(b.workspaces.list.getSnapshot()).toMatchObject({ baselinesReady: true, initialSelectionPending: true })
      history.resolve(ok({ events: [], hasMore: false }))
      await vi.waitFor(() => { expect(b.sessions.list.getSnapshot().current).toBe('s-history') })
      expect(b.workspaces.list.getSnapshot().initialSelectionPending).not.toBe(true)
    } finally {
      stop()
      history.resolve(ok({ events: [], hasMore: false }))
      await b.ctx.fiber.dispose()
    }
  })

  it('fills the startup vacuum without superseding the navigation a boot recovery shares', async () => {
    const b = bench()
    const history = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    b.api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('recent', [sid('s-history')])] as never[] }))
    b.api.onList = () => Promise.resolve(ok({ items: [
      { sessionId: sid('s-history'), updatedAt: 3, running: false, blank: false, cwd: '/w/recent' },
    ] as never[] }))
    b.api.onHistory = () => history.promise
    const stop = b.workspaces.startInitialSelection()
    try {
      await b.workspaces.refresh()
      await b.sessions.refresh()
      await vi.waitFor(() => { expect(b.api.callsOf('session.history')).toHaveLength(1) })
      const navigation = b.sessions.navigationSignal
      expect(navigation.aborted).toBe(false)
      history.resolve(ok({ events: [], hasMore: false }))
      await vi.waitFor(() => { expect(b.sessions.list.getSnapshot().current).toBe('s-history') })
      expect(navigation.aborted).toBe(false)
    } finally {
      stop()
      history.resolve(ok({ events: [], hasMore: false }))
      await b.ctx.fiber.dispose()
    }
  })

  it('ends pending feedback on a failed Workspace baseline and resumes it during an explicit retry', async () => {
    const b = bench()
    const recovery = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    b.api.onWorkspaceList = () => Promise.resolve(err({ code: 'internal', message: 'unavailable', details: {} }))
    const stop = b.workspaces.startInitialSelection()
    try {
      await b.workspaces.refresh()
      expect(b.workspaces.list.getSnapshot().state).toBe('error')
      expect(b.workspaces.list.getSnapshot().initialSelectionPending).not.toBe(true)
      await b.sessions.refresh()
      expect(b.api.callsOf('session.create')).toHaveLength(0)
      b.api.onWorkspaceList = () => recovery.promise
      const retry = b.workspaces.refresh()
      await vi.waitFor(() => { expect(b.workspaces.list.getSnapshot().initialSelectionPending).toBe(true) })
      recovery.resolve(ok({ items: [] }))
      await retry
      expect(b.workspaces.list.getSnapshot().initialSelectionPending).not.toBe(true)
      expect(b.sessions.list.getSnapshot().current).toBeUndefined()
    } finally {
      stop()
      recovery.resolve(ok({ items: [] }))
      await b.ctx.fiber.dispose()
    }
  })

  it('cancels only the startup navigation wait on disposal while another history owner completes', async () => {
    const b = bench()
    const retain = vi.spyOn(b.sessions, 'retain')
    const history = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    b.api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('recent', [sid('s-history')])] as never[] }))
    b.api.onList = () => Promise.resolve(ok({ items: [
      { sessionId: sid('s-history'), updatedAt: 3, running: false, blank: false, cwd: '/w/recent' },
    ] as never[] }))
    b.api.onHistory = () => history.promise
    const stop = b.workspaces.startInitialSelection()
    let witness: ReturnType<typeof b.sessions.retain> | undefined
    try {
      await b.workspaces.refresh()
      await b.sessions.refresh()
      await vi.waitFor(() => { expect(b.api.callsOf('session.history')).toHaveLength(1) })
      const initialSignal = retain.mock.calls.find(([, options]) => options?.source === 'controllerOperation')?.[1]?.signal
      if (initialSignal === undefined) throw new Error('Initial selection did not retain its navigation signal')
      witness = b.sessions.retain(sid('s-history'), { source: 'controllerOperation' })
      stop()
      expect(initialSignal.aborted).toBe(true)
      expect(b.workspaces.list.getSnapshot().initialSelectionPending).not.toBe(true)
      history.resolve(ok({ events: [], hasMore: false }))
      expect((await witness.ready).session.getSnapshot().openState).toBe('open')
      expect(b.sessions.list.getSnapshot().current).toBeUndefined()
    } finally {
      stop()
      history.resolve(ok({ events: [], hasMore: false }))
      witness?.release()
      await b.ctx.fiber.dispose()
    }
  })

  it('opens the recent Workspace history once baselines are ready', async () => {
    const b = bench()
    const stop = b.workspaces.startInitialSelection()
    // Nothing happens before both baselines land.
    expect(b.api.callsOf('session.create')).toHaveLength(0)

    b.api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('recent', [sid('s-history')], '2026-01-02T00:00:00.000Z')] as never[],
    }))
    b.api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s-history'), updatedAt: 3, running: false, blank: false, cwd: '/w/recent' }] as never[],
    }))
    await b.workspaces.refresh()
    await b.sessions.refresh()
    // Store notifications and the connect round trip are microtask-batched.
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(b.api.callsOf('session.create')).toEqual([])
    expect(b.sessions.list.getSnapshot().current).toBe('s-history')
    stop()
  })

  it('startup skips newer blank or subagent rows when another Workspace has visible history', async () => {
    const b = bench()
    b.api.onWorkspaceList = () => Promise.resolve(ok({
      items: [
        workspace('newer-blank', [sid('s-blank')], '2026-02-01T00:00:00.000Z'),
        workspace('older-history', [sid('s-history')], '2026-01-01T00:00:00.000Z'),
        workspace('newer-child', [sid('s-child')], '2026-03-01T00:00:00.000Z'),
      ] as never[],
    }))
    b.api.onList = () => Promise.resolve(ok({
      items: [
        { sessionId: sid('s-blank'), updatedAt: 100, running: false, blank: true, cwd: '/w/newer-blank' },
        { sessionId: sid('s-history'), updatedAt: 4, running: false, blank: false, cwd: '/w/older-history' },
        { sessionId: sid('s-child'), updatedAt: 200, running: false, blank: false, origin: 'subagent', cwd: '/w/newer-child' },
      ] as never[],
    }))
    const stop = b.workspaces.startInitialSelection()
    await b.workspaces.refresh()
    await b.sessions.refresh()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(b.sessions.list.getSnapshot().current).toBe('s-history')
    expect(b.api.callsOf('session.create')).toEqual([])
    stop()
  })

  it('falls back to a blank recent Workspace when it has no history', async () => {
    const b = bench()
    b.api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('recent', [], '2026-01-02T00:00:00.000Z')] as never[],
    }))
    b.api.onCreate = () => Promise.resolve(ok({ sessionId: sid('s-new') }))
    const stop = b.workspaces.startInitialSelection()
    await b.workspaces.refresh()
    await b.sessions.refresh()
    await new Promise(resolve => setTimeout(resolve, 0))
    const recentCreate = b.api.callsOf('session.create')[0]
    expect(recentCreate).toMatchObject({ workspaceId: 'recent' })
    expect(typeof callField(recentCreate, 'draftId')).toBe('string')
    expect(typeof callField(recentCreate, 'sessionId')).toBe('string')
    expect(b.sessions.list.getSnapshot().current).toBe('s-new')
    stop()
  })

  it('stays idle when a session is already current or no recent Workspace exists', async () => {
    const withCurrent = bench()
    withCurrent.api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s1'), updatedAt: 1, running: false, blank: false }] as never[],
    }))
    await withCurrent.sessions.refresh()
    withCurrent.sessions.open(sid('s1'))
    withCurrent.api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('w1', [sid('s1')])] as never[] }))
    const stopCurrent = withCurrent.workspaces.startInitialSelection()
    await withCurrent.workspaces.refresh()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(withCurrent.api.callsOf('session.create')).toHaveLength(0)
    expect(withCurrent.workspaces.list.getSnapshot().initialSelectionPending).not.toBe(true)
    stopCurrent()

    const noRecent = bench()
    const stopEmpty = noRecent.workspaces.startInitialSelection()
    await noRecent.workspaces.refresh()
    await noRecent.sessions.refresh()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(noRecent.api.callsOf('session.create')).toHaveLength(0)
    expect(noRecent.workspaces.list.getSnapshot().initialSelectionPending).not.toBe(true)
    expect(() => noRecent.workspaces.startInitialSelection()).toThrow(/already started/)
    stopEmpty()
  })

  it('re-adopts a saved blank under its recorded preset through the reuse arm', async () => {
    const b = bench()
    b.api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s-blank'), updatedAt: 1, running: false, blank: true, cwd: '/w/alpha', agentPreset: 'minimal' }] as never[],
    }))
    b.api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('alpha', [sid('s-blank')])] as never[] }))
    await b.sessions.refresh()
    b.sessions.open(sid('s-blank'))
    b.api.onCreate = payload => Promise.resolve(ok({
      sessionId: (payload as { sessionId?: SessionId }).sessionId ?? sid('s-unexpected'),
    }))

    const stop = b.workspaces.startInitialSelection()
    await b.workspaces.refresh()
    await new Promise(resolve => setTimeout(resolve, 0))
    // The saved blank is named directly with its recorded preset — the
    // draft reservation is a New Session concept and must not tag along.
    expect(b.api.callsOf('session.create')).toEqual([{
      workspaceId: 'alpha', sessionId: 's-blank', reuseWorkspaceBlank: true, agentPreset: 'minimal',
    }])
    expect(b.sessions.list.getSnapshot().current).toBe('s-blank')
    stop()
  })

  it('keeps a recovered saved blank readable without recreating or activating its Agent', async () => {
    const b = bench()
    b.api.onList = async () => ok({ items: [{ sessionId: sid('s-blank'), updatedAt: 1, running: false,
      blank: true, cwd: '/w/alpha', executionRestriction: 'recovery-read-only' }] })
    b.api.onWorkspaceList = async () => ok({ items: [workspace('alpha', [sid('s-blank')])] })
    await b.sessions.refresh()
    b.sessions.open(sid('s-blank'))
    const stop = b.workspaces.startInitialSelection()
    try {
      await b.workspaces.refresh()
      await vi.waitFor(() =>{  expect(b.workspaces.list.getSnapshot().initialSelectionPending).not.toBe(true) })
      expect(b.api.callsOf('session.create')).toEqual([])
      expect(b.api.callsOf('session.activate')).toEqual([])
      expect(b.sessions.list.getSnapshot().current).toBe('s-blank')
    } finally { stop(); await b.ctx.fiber.dispose() }
  })

  it('restores a saved blank under the default once its recorded preset is undeclared', async () => {
    const b = bench()
    b.api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s-blank'), updatedAt: 1, running: false, blank: true, cwd: '/w/alpha', agentPreset: 'gone' }] as never[],
    }))
    b.api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('alpha', [sid('s-blank')])] as never[] }))
    await b.sessions.refresh()
    b.sessions.open(sid('s-blank'))
    b.api.onCreate = payload => Promise.resolve(
      callField(payload, 'agentPreset') === undefined
        ? ok({ sessionId: sid('s-blank') })
        : err<{ sessionId: SessionId }>({ code: 'agent-preset-not-found', message: 'gone', details: { agentPreset: 'gone', available: [] } }),
    )

    const stop = b.workspaces.startInitialSelection()
    await b.workspaces.refresh()
    await new Promise(resolve => setTimeout(resolve, 0))
    const creates = b.api.callsOf('session.create')
    expect(creates).toHaveLength(2)
    expect(creates[0]).toMatchObject({ sessionId: 's-blank', reuseWorkspaceBlank: true, agentPreset: 'gone' })
    expect(creates[1]).toMatchObject({ sessionId: 's-blank', reuseWorkspaceBlank: true })
    expect(callField(creates[1], 'agentPreset')).toBeUndefined()
    expect(b.sessions.list.getSnapshot().current).toBe('s-blank')
    stop()
  })

  it('an explicit clear cancels initial selection even when creation finishes later', async () => {
    const b = bench()
    const creating = deferred<Awaited<ReturnType<FakeApiClient['onCreate']>>>()
    b.api.onWorkspaceList = () => Promise.resolve(ok({ items: [workspace('initial')] as never[] }))
    b.api.onCreate = () => creating.promise
    const stop = b.workspaces.startInitialSelection()
    try {
      await Promise.all([b.workspaces.refresh(), b.sessions.refresh()])
      await vi.waitFor(() => { expect(b.api.callsOf('session.create')).toHaveLength(1) })
      b.sessions.clear()
      expect(b.workspaces.list.getSnapshot().initialSelectionPending).not.toBe(true)
      creating.resolve(ok({ sessionId: sid('late-initial') }))
      await vi.waitFor(() => { expect(b.sessions.list.getSnapshot().ids).toContain('late-initial') })
      expect(b.sessions.list.getSnapshot().current).toBeUndefined()
      expect(b.sessions.binding(sid('late-initial'))).toBeUndefined()
    } finally {
      stop()
    }
  })

  it('does not open a session that lands in the archive set mid-commit', async () => {
    const b = bench()
    const historyGate = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    b.api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('recent', [sid('s-history')], '2026-01-02T00:00:00.000Z')] as never[],
    }))
    b.api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s-history'), updatedAt: 3, running: false, blank: false, cwd: '/w/recent' }] as never[],
    }))
    b.api.onHistory = () => historyGate.promise
    const stop = b.workspaces.startInitialSelection()
    try {
      await b.workspaces.refresh()
      await b.sessions.refresh()
      await vi.waitFor(() => { expect(b.api.callsOf('session.history')).toHaveLength(1) })
      // The archive frame lands while the retained open is in flight; the
      // commit must recheck the union before selecting.
      b.workspaces.handleHostEnvelope({
        rpcId: 'archive-mid-open' as never,
        payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [sid('s-history')] },
      } as never)
      historyGate.resolve(ok({ events: [], hasMore: false }))
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(b.sessions.list.getSnapshot().current).toBeUndefined()
    } finally {
      stop()
    }
  })

  it('a failed connect returns to waiting and retries on the next list change', async () => {
    const b = bench()
    b.api.onWorkspaceList = () => Promise.resolve(ok({
      items: [workspace('recent', [], '2026-01-02T00:00:00.000Z')] as never[],
    }))
    b.api.onCreate = () => Promise.resolve(err({ code: 'internal', message: 'attach exploded', details: {} }))
    const stop = b.workspaces.startInitialSelection()
    await b.workspaces.refresh()
    await b.sessions.refresh()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(b.api.callsOf('session.create')).toHaveLength(1)
    expect(b.sessions.list.getSnapshot().current).toBeUndefined()
    expect(b.workspaces.list.getSnapshot().initialSelectionPending).not.toBe(true)

    // Recovery: the next workspace-list change re-runs the reconcile.
    b.api.onCreate = () => Promise.resolve(ok({ sessionId: sid('s-retry') }))
    await b.workspaces.refresh()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(b.api.callsOf('session.create')).toHaveLength(2)
    expect(b.sessions.list.getSnapshot().current).toBe('s-retry')
    expect(b.workspaces.list.getSnapshot().initialSelectionPending).not.toBe(true)
    stop()
  })
})
