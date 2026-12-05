// @vitest-environment node
import { Context } from '@deepseek-ai/cordis'
import { clientSessionKey, installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { describe, expect, it, vi } from 'vitest'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionId, WorkspaceId } from '@deepseek-ai/dsh-api-remotes/client'
import { SessionRuntime } from '../src/client/sessions/service.ts'
import { createTestSessionRuntimePool } from './session-pool-fixture.client.ts'
import { WorkspaceRuntime } from '../src/client/workspaces/service.ts'
import type { WorkspaceArchiveSnapshot } from '../src/client/workspaces/manager.ts'
import { WorkspaceResourceRegistry, workspaceResourceAddress } from '../src/client/workspace-resources.ts'
import { PermissionCatalogDirectory } from '../src/client/permission-catalog.ts'
import { DeploymentContextRuntime } from '../src/client/deployment-context.ts'
import { ProjectUiPolicyRuntime } from '../src/client/project-policy.ts'
import { createSnapshotStore } from '../src/client/contract/store.ts'
import type { SessionRuntimeTarget } from '../src/client/contract/sessions.ts'
import type { WorkspaceResourceTarget } from '../src/client/workspace-resources.ts'
import { FakeApiClient, deferred, err, fakeRemote, ok } from './fake-api.client.ts'

function connection(api: FakeApiClient, onStart?: (sinks: Parameters<ConnectionHandle['start']>[0]) => void): ConnectionHandle {
  return {
    metadataTiming: { requestTimeoutMs: 15000, retryAfterMs: 10000 },
    api,
    isLoopback: true,
    interactions: 'none',
    hostDescription: { getSnapshot: () => undefined, subscribe: () => () => {} },
    state: { getSnapshot: () => undefined, subscribe: () => () => {} },
    rpc: { call: () => Promise.reject(new Error('unexpected rpc')) },
    reconnect: () => {},
    start: (sinks) => {
      onStart?.(sinks)
      return { stop: () => {} }
    },
  }
}

describe('SessionRuntimePool', () => {
  it('holds the remote runtime for the entire Gateway invocation, including uncatalogued sessions', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const project = new FakeApiClient()
    const sessionId = 'known' as SessionId
    const target = { kind: 'project' as const, projectId: 7 }
    project.onList = () => Promise.resolve(ok({ items: [{ sessionId, updatedAt: 1, running: false, blank: true }] }))
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const remote = connection(project, (sinks) => {
      queueMicrotask(() => sinks.onConnected?.({
        version: 'test', cwd: '/project', attachedSessions: 0, home: '/home/test', canOpenPath: true,
      }))
    })
    const pool = createTestSessionRuntimePool(ctx, base, { ...connection(api), forTarget: () => remote }, fakeRemote())
    try {
      await pool.ensureSession(target, sessionId)
      const key = clientSessionKey(target, 'not-in-list' as SessionId)
      const first = pool.retainAgentScope(key), second = pool.retainAgentScope(key)
      const scope = first.binding.ctx
      pool.setAdditionalStaged([])
      expect(pool.runtimeTargetFor(key)).toMatchObject(target)
      expect(second.binding.ctx).toBe(scope)
      first.release()
      first[Symbol.dispose]()
      expect(pool.runtimeTargetFor(key)).toMatchObject(target)
      second.release()
      expect(() => pool.runtimeTargetFor(key)).toThrow(/not retained/)
    } finally { await ctx.fiber.dispose() }
  })

  it('withdraws Gateway scopes and all job access immediately on account invalidation', async () => {
    const ctx = new Context(), api = new FakeApiClient()
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote())
    const key = pool.keyFor('private' as SessionId), job = 'job' as never
    try {
      pool.invalidateAccount()
      expect(() => pool.retainAgentScope(key)).toThrow(/invalidated/)
      expect(() => pool.observeJob(undefined, job)).toThrow(/invalidated/)
      expect(() => pool.observeJob(key, job)).toThrow(/invalidated/)
      await expect(pool.killJob(key, job)).rejects.toThrow(/invalidated/)
      expect(api.callsOf('jobs.kill')).toHaveLength(0)
      expect(api.callsOf('jobs.output')).toHaveLength(0)
    } finally { await ctx.fiber.dispose() }
  })

  it('publishes one successful list time and expires it without issuing another read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const ctx = new Context()
    const api = new FakeApiClient()
    const account = new ProjectUiPolicyRuntime()
    account.setVerifiedAccountId(7)
    ctx.reflect.provide('projectUiPolicy', account, undefined)
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote(), undefined, account)
    const target = { kind: 'personal', nodeId: '10000000-0000-4000-8000-000000000008',
      runtimeId: '10000000-0000-4000-8000-000000000009' } as SessionRuntimeTarget
    const first = deferred<Awaited<ReturnType<FakeApiClient['onList']>>>()
    api.onList = () => first.promise
    try {
      pool.handleConnected({ version: 'test', cwd: '/safe', home: '/home', attachedSessions: 0, canOpenPath: false,
        executionAuthorityRequired: true, runtimeTarget: target })
      const result = pool.refresh()
      expect(api.callsOf('session.list')).toHaveLength(1)
      vi.advanceTimersByTime(250)
      first.resolve(ok({ items: [] }))
      await result
      expect(pool.listReadTimings.getSnapshot()).toEqual([{ nodeId: target.nodeId, runtimeId: target.runtimeId, durationMs: 250 }])
      vi.advanceTimersByTime(29_999)
      expect(pool.listReadTimings.getSnapshot()).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(pool.listReadTimings.getSnapshot()).toEqual([])
      expect(api.callsOf('session.list')).toHaveLength(1)
    } finally { await ctx.fiber.dispose(); vi.useRealTimers() }
  })

  it.each(['account', 'generation', 'node'] as const)('cannot publish an in-flight list after the %s changes', async (reason) => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const account = new ProjectUiPolicyRuntime()
    account.setVerifiedAccountId(7)
    ctx.reflect.provide('projectUiPolicy', account, undefined)
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote(), undefined, account)
    const target = { kind: 'personal', nodeId: '10000000-0000-4000-8000-000000000008',
      runtimeId: '10000000-0000-4000-8000-000000000009' } as SessionRuntimeTarget
    const later = deferred<Awaited<ReturnType<FakeApiClient['onList']>>>()
    try {
      api.onList = async () => ok({ items: [] })
      pool.handleConnected({ version: 'test', cwd: '/safe', home: '/home', attachedSessions: 0, canOpenPath: false,
        executionAuthorityRequired: true, runtimeTarget: target })
      await pool.refresh()
      expect(pool.listReadTimings.getSnapshot()).toHaveLength(1)
      api.onList = () => later.promise
      const result = pool.refresh()
      if (reason === 'account') {
        account.setVerifiedAccountId(undefined)
        account.setVerifiedAccountId(7)
      } else if (reason === 'generation') pool.handleDisconnected()
      else pool.setBaseRuntimeTarget({ ...target, nodeId: '10000000-0000-4000-8000-000000000001' as NonNullable<SessionRuntimeTarget['nodeId']> })
      expect(pool.listReadTimings.getSnapshot()).toEqual([])
      later.resolve(ok({ items: [] }))
      await result
      expect(pool.listReadTimings.getSnapshot()).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('uses the verified computer for browser submissions after a Host handshake omits it', async () => {
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const api = new FakeApiClient(), handle = connection(api)
    const account = new ProjectUiPolicyRuntime()
    account.setVerifiedAccountId(7)
    const entry = { nodeId: '10000000-0000-4000-8000-000000000006', name: 'Primary' } as NonNullable<ReturnType<DeploymentContextRuntime['getSnapshot']>['context']>['entry']
    const deployment = new DeploymentContextRuntime(handle.metadataTiming)
    vi.spyOn(deployment, 'getSnapshot').mockReturnValue({ phase: 'ready', showComputer: true, aggregateComputers: true,
      context: { mode: 'multi', revision: '1', entry, primary: { ...entry, origin: 'https://harness.invalid' }, scope: 'organization',
        role: 'primary', refreshAfterMs: 30000, legacyMigrationRequired: false } })
    ctx.reflect.provide('connection', handle, undefined)
    ctx.reflect.provide('projectUiPolicy', account, undefined)
    ctx.reflect.provide('deploymentContext', deployment, undefined)
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, handle, fakeRemote())
    const bare = { kind: 'personal', runtimeId: '10000000-0000-4000-8000-000000000009' } as SessionRuntimeTarget
    const located = { ...bare, nodeId: '10000000-0000-4000-8000-000000000008' } as SessionRuntimeTarget
    const slots = new Map<string, string>()
    vi.stubGlobal('location', new URL('https://harness.invalid/'))
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => slots.get(key) ?? null,
      setItem: (key: string, value: string) => { slots.set(key, value) }, removeItem: (key: string) => { slots.delete(key) } })
    const send = vi.fn(async (url: URL, init: RequestInit) => {
      expect(url.searchParams.get('dshNode')).toBe(located.nodeId)
      if (typeof init.body !== 'string') throw new Error('Expected a JSON request body')
      const { rpcId } = JSON.parse(init.body) as { rpcId: string }
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value: { accepted: true } } },
        { headers: { 'x-dsh-runtime-id': bare.runtimeId! } })
    })
    vi.stubGlobal('fetch', send)
    try {
      pool.setBaseRuntimeTarget(bare)
      const id = 'retained-personal-chat' as SessionId
      api.onList = async () => ok({ items: [{ sessionId: id, updatedAt: 1, running: false, blank: false }] })
      await base.refresh()
      const reference = pool.retain(pool.keyFor(id), { source: 'controllerOperation' })
      try {
        await reference.ready
        pool.setBaseRuntimeTarget(located)
        pool.setBaseRuntimeTarget(bare)
        expect((await reference.binding.session.prompt([{ type: 'text', text: 'queued from the same tab' }], 'queue')).ok).toBe(true)
        expect(send).toHaveBeenCalledOnce()
      } finally { reference.release() }
    } finally {
      await ctx.fiber.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('reuses a verified Runtime list when another directory publication leaves its source and target unchanged', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const id = 'verified-list' as SessionId
    api.onList = async () => ok({ items: [{ sessionId: id, updatedAt: 1, running: false, blank: false }] })
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote())
    try {
      await base.refresh()
      const state = base.list.getSnapshot()
      const keys = vi.fn(Reflect.ownKeys)
      base.list.set({ ...state, byId: new Proxy<typeof state.byId>(state.byId, { ownKeys: keys }) })
      await vi.waitFor(() =>{  expect(keys.mock.calls.length).toBeGreaterThan(0) })
      const reads = keys.mock.calls.length
      pool.installPersonalDirectory([], false)
      pool.installPersonalDirectory([], false)
      expect(keys).toHaveBeenCalledTimes(reads)
      expect(pool.list.getSnapshot().ids).toContain(pool.keyFor(id))
      pool.setBaseRuntimeTarget({ kind: 'project', projectId: 8, projectName: 'Next' })
      expect(keys.mock.calls.length).toBeGreaterThan(reads)
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps directory snapshots when clearing an already empty workbench', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const id = 'empty-workbench-directory' as SessionId
    api.onList = async () => ok({ items: [{ sessionId: id, updatedAt: 1, running: false, blank: false }] })
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote())
    try {
      await base.refresh()
      const aggregate = pool.list.getSnapshot()
      const scope = pool.currentScopeList.getSnapshot()
      expect(aggregate.ids).toContain(pool.keyFor(id))
      pool.setAdditionalStaged([])
      expect(pool.list.getSnapshot()).toBe(aggregate)
      expect(pool.currentScopeList.getSnapshot()).toBe(scope)
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps initial Workspace history selection through the first project identity', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const description = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    const sessionList = deferred<Awaited<ReturnType<FakeApiClient['onList']>>>()
    const workspaceList = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    const connected = deferred<undefined>()
    api.onDescribe = () => description.promise
    api.onList = () => sessionList.promise
    api.onWorkspaceList = () => workspaceList.promise
    installConnection(ctx, { transport: {
      createApiClient: () => api,
      rpc: { call: () => Promise.reject(new Error('unexpected rpc')) },
    } })
    const handle = ctx.get('connection') as ConnectionHandle | undefined
    if (handle === undefined) throw new Error('Client connection was not installed')
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false, persistSelection: false })
    const pool = createTestSessionRuntimePool(ctx, base, handle, fakeRemote())
    const workspaces = new WorkspaceRuntime(ctx, handle.api, pool)
    const stopSelection = workspaces.startInitialSelection()
    const loop = handle.start({
      onConnected: (value) => {
        const baseline = workspaces.handleConnected()
        pool.handleConnected(value, baseline)
        connected.resolve(undefined)
      },
    })
    const target = { kind: 'project' as const, projectId: 7 }
    const id = 'project-history' as SessionId
    const key = clientSessionKey(target, id)
    try {
      description.resolve(ok({ version: 'test', cwd: '/project', home: '/home', attachedSessions: 0, canOpenPath: false,
        executionAuthorityRequired: true, runtimeTarget: target }))
      await connected.promise
      expect(api.callsOf('workspace.list')).toHaveLength(1)
      expect(api.callsOf('session.list')).toHaveLength(1)
      sessionList.resolve(ok({ items: [{ sessionId: id, updatedAt: 1, running: false, blank: false, cwd: '/project' }] }))
      await pool.refresh()
      expect(workspaces.list.getSnapshot().baselinesReady).toBe(false)
      expect(pool.list.getSnapshot().current).toBeUndefined()
      workspaceList.resolve(ok({ items: [{ workspaceId: 'project-workspace' as WorkspaceId, path: '/project', title: 'Project',
        sessionIds: [id], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }] }))
      await workspaces.refresh()
      await vi.waitFor(() => { expect(pool.list.getSnapshot().current).toBe(key) })
      expect(pool.binding(key)?.session.getSnapshot().openState).toBe('open')
      expect(api.callsOf('session.history')).toHaveLength(1)
      expect(api.callsOf('session.create')).toEqual([])
    } finally {
      stopSelection()
      loop.stop()
      description.resolve(ok({ version: 'test', cwd: '/', home: '/', attachedSessions: 0, canOpenPath: false }))
      sessionList.resolve(ok({ items: [] }))
      workspaceList.resolve(ok({ items: [] }))
      await ctx.fiber.dispose()
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(0) })
    }
  })

  it.each(['clear before identity', 'clear while opening', 'navigate while opening', 'account withdrawal'] as const)(
    'lets %s supersede project startup selection', async (action) => {
      const ctx = new Context()
      const api = new FakeApiClient()
      const target = { kind: 'project' as const, projectId: 7 }
      const recent = 'recent-history' as SessionId
      const manual = 'manual-history' as SessionId
      const recentKey = clientSessionKey(target, recent)
      const manualKey = clientSessionKey(target, manual)
      const history = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
      const requested = deferred<undefined>()
      api.onHistory = ({ sessionId }) => {
        if (sessionId !== recent) return Promise.resolve(ok({ events: [], hasMore: false }))
        requested.resolve(undefined)
        return history.promise
      }
      api.onList = async () => ok({ items: [recent, manual].map((sessionId, index) => ({
        sessionId, updatedAt: 2 - index, running: false, blank: false, cwd: '/project',
      })) })
      api.onWorkspaceList = async () => ok({ items: [{
        workspaceId: 'project-workspace' as WorkspaceId, path: '/project', title: 'Project', sessionIds: [recent, manual],
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      }] })
      const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false, persistSelection: false })
      const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote())
      const workspaces = new WorkspaceRuntime(ctx, api, pool)
      const stopSelection = workspaces.startInitialSelection()
      try {
        if (action === 'clear before identity') pool.clear()
        pool.setBaseRuntimeTarget(target)
        await Promise.all([pool.refresh(), workspaces.refresh()])
        expect(workspaces.list.getSnapshot().baselinesReady).toBe(true)
        if (action === 'clear before identity') {
          expect(api.callsOf('session.history')).toEqual([])
        } else {
          await requested.promise
          const signal = api.lastHistorySignal
          if (action === 'account withdrawal') pool.invalidateAccount()
          else if (action === 'navigate while opening') pool.open(manualKey)
          else pool.clear()
          await vi.waitFor(() => { expect(signal?.aborted).toBe(true) })
          history.resolve(ok({ events: [], hasMore: false }))
          await vi.waitFor(() => { expect(base.binding(recent)).toBeUndefined() })
        }
        expect(pool.list.getSnapshot().current).toBe(action === 'navigate while opening' ? manualKey : undefined)
        expect(pool.binding(recentKey)).toBeUndefined()
        if (action === 'account withdrawal') expect(pool.list.getSnapshot().ids).toEqual([])
      } finally {
        stopSelection()
        history.resolve(ok({ events: [], hasMore: false }))
        await ctx.fiber.dispose()
      }
    },
  )

  it('keeps the personal bootstrap intent through progressive boot resolution and supersedes it on a post-connect target change', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false, persistSelection: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote())
    try {
      const initial = pool.beginNavigation()
      pool.setBaseRuntimeTarget({ kind: 'personal' })
      expect(initial.aborted).toBe(false)
      // Progressive boot resolution: the connection layer and the handshake
      // can refine the target identity before the first authority completes.
      // No Session can open without a connection, so these declarations have
      // no navigation to protect and must not supersede the startup intent.
      pool.setBaseRuntimeTarget({ kind: 'personal', runtimeId: '10000000-0000-4000-8000-000000000001' } as SessionRuntimeTarget)
      expect(initial.aborted).toBe(false)
      pool.handleConnected({ version: 'test', cwd: '/safe', home: '/home', attachedSessions: 0, canOpenPath: false,
        executionAuthorityRequired: true, runtimeTarget: { kind: 'personal', runtimeId: '10000000-0000-4000-8000-000000000001' } as SessionRuntimeTarget })
      expect(initial.aborted).toBe(false)
      pool.setBaseRuntimeTarget({ kind: 'project', projectId: 7 })
      expect(initial.aborted).toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('projects current-space failures and withdraws their late retries with the account', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const first = deferred<Awaited<ReturnType<FakeApiClient['onList']>>>()
    const retry = deferred<Awaited<ReturnType<FakeApiClient['onList']>>>()
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote())
    const operations: Promise<void>[] = []
    const failure = { code: 'internal' as const, message: 'synthetic current-space failure', details: {} }
    try {
      expect(pool.currentScopeList.getSnapshot()).toMatchObject({ phase: 'pending', state: 'idle', error: null })
      api.onList = () => first.promise
      operations.push(pool.refresh(), pool.refresh())
      await vi.waitFor(() => {
        expect(pool.currentScopeList.getSnapshot()).toMatchObject({ state: 'loading', error: null })
      })
      expect(api.callsOf('session.list')).toHaveLength(1)
      first.resolve(err(failure))
      await Promise.all(operations)
      expect(pool.currentScopeList.getSnapshot()).toMatchObject({ state: 'error', error: failure })
      expect(pool.list.getSnapshot()).toMatchObject({ state: 'error', error: failure })
      api.onList = () => retry.promise
      operations.push(pool.refresh())
      pool.invalidateAccount()
      const withdrawn = pool.currentScopeList.getSnapshot()
      expect(withdrawn).toMatchObject({ ids: [], byId: {}, phase: 'pending', state: 'idle', error: null })
      retry.resolve(ok({ items: [{ sessionId: 'late' as SessionId, updatedAt: 1, running: false, blank: false }] }))
      await Promise.all(operations)
      expect(pool.currentScopeList.getSnapshot()).toBe(withdrawn)
      expect(pool.list.getSnapshot()).toEqual(withdrawn)
      await pool.refresh()
      expect(api.callsOf('session.list')).toHaveLength(2)
    } finally {
      first.resolve(ok({ items: [] }))
      retry.resolve(ok({ items: [] }))
      await Promise.allSettled(operations)
      await ctx.fiber.dispose()
    }
  })

  it.each(['account', 'target'] as const)('cancels the unshown saved window on %s withdrawal without adopting its late reply', async (cause) => {
    const storage = new Map([['dsh.sessions.current', JSON.stringify({ sessionId: 'saved' })]])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
    })
    const ctx = new Context()
    const api = new FakeApiClient()
    const list = deferred<Awaited<ReturnType<FakeApiClient['onList']>>>()
    const history = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onList = () => list.promise
    api.onHistory = () => history.promise
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote())
    try {
      pool.handleConnected()
      const oldSignal = api.lastHistorySignal
      expect(api.callsOf('session.history')).toHaveLength(1)
      expect(pool.list.getSnapshot().current).toBeUndefined()
      if (cause === 'account') pool.invalidateAccount()
      else pool.setBaseRuntimeTarget({ kind: 'project', projectId: 9 })
      expect(oldSignal?.aborted).toBe(true)
      api.onHistory = async () => ok({ events: [], hasMore: false })
      list.resolve(ok({ items: [{ sessionId: 'saved' as SessionId, updatedAt: 1, running: false, blank: true }] }))
      await base.refresh()
      history.resolve(ok({ events: [], hasMore: false }))
      await history.promise
      expect(pool.binding(clientSessionKey({ kind: 'personal' }, 'saved' as SessionId))).toBeUndefined()
      if (cause === 'account') {
        expect(pool.list.getSnapshot().current).toBeUndefined()
        expect(pool.list.getSnapshot().ids).toEqual([])
        expect(api.callsOf('session.history')).toHaveLength(1)
      } else {
        const key = clientSessionKey({ kind: 'project', projectId: 9 }, 'saved' as SessionId)
        expect(pool.list.getSnapshot().current).toBe(key)
        expect(pool.binding(key)?.session.getSnapshot().openState).toBe('open')
        expect(api.callsOf('session.history')).toHaveLength(2)
      }
    } finally {
      list.resolve(ok({ items: [] }))
      history.resolve(ok({ events: [], hasMore: false }))
      await ctx.fiber.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('merges legacy shared archive facts with frames until a versioned snapshot replaces them', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const ids = ['baseline-a', 'frame-b', 'late-c'].map(id => id as SessionId)
    api.onList = async () => ok({ items: ids.map(sessionId => ({ sessionId, updatedAt: 1, running: false, blank: false })) })
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote())
    const baseline = deferred<WorkspaceArchiveSnapshot | undefined>()
    try {
      pool.handleConnected(undefined, baseline.promise)
      await base.refresh()
      pool.handleHostEnvelope({ rpcId: 'legacy-b' as never, payload: {
        type: 'host/archived-sessions-changed', archivedSessionIds: [ids[1]!],
      } })
      baseline.resolve({ archivedSessionIds: [ids[1]!, ids[0]!], archiveRevision: 0 })
      pool.handleHostEnvelope({ rpcId: 'legacy-c' as never, payload: {
        type: 'host/archived-sessions-changed', archivedSessionIds: [ids[2]!],
      } })
      await baseline.promise
      expect(new Set(Object.keys(pool.list.getSnapshot().archivedById))).toEqual(
        new Set(ids.map(id => clientSessionKey({ kind: 'personal' }, id))),
      )
      pool.handleHostEnvelope({ rpcId: 'versioned-clear' as never, payload: {
        type: 'host/archived-sessions-changed', archivedSessionIds: [], archiveRevision: 1,
      } })
      expect(pool.list.getSnapshot().archivedById).toEqual({})
    } finally { baseline.resolve(undefined); await ctx.fiber.dispose() }
  })

  it('keeps newer archive frames when a shared baseline settles after them', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const id = 'shared-archive' as SessionId
    const key = clientSessionKey({ kind: 'personal' }, id)
    api.onList = async () => ok({ items: [{ sessionId: id, updatedAt: 1, running: false, blank: false }] })
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote())
    const baseline = deferred<WorkspaceArchiveSnapshot | undefined>()
    try {
      pool.handleConnected(undefined, baseline.promise)
      await base.refresh()
      pool.handleHostEnvelope({ rpcId: 'newer' as never, payload: {
        type: 'host/archived-sessions-changed', archivedSessionIds: [], archiveRevision: 2,
      } })
      baseline.resolve({ archivedSessionIds: [id], archiveRevision: 1 })
      await baseline.promise
      expect(pool.list.getSnapshot().ids).toEqual([key])
      pool.handleHostEnvelope({ rpcId: 'newest' as never, payload: {
        type: 'host/archived-sessions-changed', archivedSessionIds: [id], archiveRevision: 3,
      } })
      pool.handleHostEnvelope({ rpcId: 'stale' as never, payload: {
        type: 'host/archived-sessions-changed', archivedSessionIds: [], archiveRevision: 2,
      } })
      expect(pool.list.getSnapshot().archivedById[key]?.id).toBe(key)
      expect(api.callsOf('workspace.list')).toHaveLength(0)
    } finally { baseline.resolve(undefined); await ctx.fiber.dispose() }
  })

  it('drops old-generation and old-target archive baselines without retaining their requests', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const id = 'colliding-archive' as SessionId
    api.onList = async () => ok({ items: [{ sessionId: id, updatedAt: 1, running: false, blank: false }] })
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote())
    const old = deferred<WorkspaceArchiveSnapshot | undefined>()
    const next = deferred<WorkspaceArchiveSnapshot | undefined>()
    try {
      pool.handleConnected(undefined, old.promise)
      pool.handleHostEnvelope({ rpcId: 'old-target-high-revision' as never, payload: {
        type: 'host/archived-sessions-changed', archivedSessionIds: [id], archiveRevision: 8,
      } })
      pool.handleDisconnected()
      pool.setBaseRuntimeTarget({ kind: 'project', projectId: 7 })
      pool.handleConnected(undefined, next.promise)
      await base.refresh()
      next.resolve({ archivedSessionIds: [], archiveRevision: 1 })
      await next.promise
      old.resolve({ archivedSessionIds: [id], archiveRevision: 9 })
      await old.promise
      expect(pool.list.getSnapshot().ids).toEqual([clientSessionKey({ kind: 'project', projectId: 7 }, id)])
      expect(pool.list.getSnapshot().archivedById).toEqual({})
      expect(api.callsOf('workspace.list')).toHaveLength(0)
    } finally { old.resolve(undefined); next.resolve(undefined); await ctx.fiber.dispose() }
  })

  it('keeps unrelated pooled summaries stable and refreshes renamed runtime labels', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const first = 'pool-first' as SessionId
    const second = 'pool-second' as SessionId
    api.onList = async () => ok({ items: [first, second].map(sessionId => ({
      sessionId, updatedAt: 1, running: false, blank: false,
    })) })
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(api), fakeRemote())
    try {
      pool.setBaseRuntimeTarget({ kind: 'project', projectId: 7, projectName: 'Before' })
      await base.refresh()
      const firstKey = pool.keyFor(first)
      const secondKey = pool.keyFor(second)
      const before = pool.list.getSnapshot()
      base.handleHostEnvelope({
        rpcId: 'status' as never,
        payload: { type: 'host/session-status', sessionId: first, running: true },
      })
      await Promise.resolve()
      const after = pool.list.getSnapshot()
      expect(after.byId[firstKey]?.running).toBe(true)
      expect(after.byId[firstKey]).not.toBe(before.byId[firstKey])
      expect(after.byId[secondKey]).toBe(before.byId[secondKey])
      pool.setBaseRuntimeTarget({ kind: 'project', projectId: 7, projectName: 'After' })
      expect(pool.list.getSnapshot().byId[secondKey]?.workspaceName).toBe('After')
      expect(pool.list.getSnapshot().byId[secondKey]).not.toBe(after.byId[secondKey])
    } finally { await ctx.fiber.dispose() }
  })

  it('loads a project session through a target runtime without merging its transport', async () => {
    const ctx = new Context()
    const baseApi = new FakeApiClient()
    const projectApi = new FakeApiClient()
    projectApi.onList = () => Promise.resolve(ok({ items: [{
      sessionId: 'project-session' as SessionId,
      updatedAt: 10,
      running: false,
      blank: false,
      cwd: '/projects/demo',
    }] }))
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const targetConnection = connection(projectApi, (sinks) => {
      queueMicrotask(() => sinks.onConnected?.({
        version: 'test', cwd: '/projects/demo', attachedSessions: 0, home: '/home/test', canOpenPath: true,
      }))
    })
    const baseConnection: ConnectionHandle = { ...connection(baseApi), forTarget: () => targetConnection }
    const pool = createTestSessionRuntimePool(ctx, base, baseConnection, fakeRemote())
    const stopProvider = pool.provide({
      hooks: ['marker'],
      resolve: () => ({ hooks: { marker: { getSnapshot: () => 'owned', subscribe: () => () => {} } } }),
    })

    await expect(pool.ensureSession({ kind: 'project', projectId: 7, projectName: 'Demo' }, 'project-session' as SessionId)).resolves.toBe(true)
    expect(pool.runtimeTargetFor('project-session' as SessionId)).toEqual({ kind: 'project', projectId: 7, projectName: 'Demo' })
    expect(pool.binding('project-session' as SessionId)).toBeUndefined()
    pool.open('project-session' as SessionId)
    expect(pool.binding('project-session' as SessionId)?.hostDescription).toBe(targetConnection.hostDescription)
    expect(pool.binding('project-session' as SessionId)?.hostDescription).not.toBe(baseConnection.hostDescription)
    expect(pool.list.getSnapshot().byId[clientSessionKey({ kind: 'project', projectId: 7 }, 'project-session' as SessionId)]).toMatchObject({
      cwd: '/projects/demo', projectId: 7, workspaceName: 'Demo',
    })
    expect(baseApi.callsOf('session.list')).toHaveLength(0)
    expect(projectApi.callsOf('session.list')).toHaveLength(1)
    expect(pool.provideInfoFor('project-session' as SessionId)?.hooks.marker?.getSnapshot()).toBe('owned')
    stopProvider()
    expect(pool.provideInfoFor('project-session' as SessionId)?.hooks.marker).toBeUndefined()

    pool.open('project-session' as SessionId)
    expect(pool.list.getSnapshot().current).toBe(clientSessionKey({ kind: 'project', projectId: 7 }, 'project-session' as SessionId))
    ctx.provide('connection', baseConnection)
    const workspaces = new WorkspaceRuntime(ctx, baseApi, pool)
    await workspaces.openPath('/project/report.pdf')
    await workspaces.openPath('/local/report.pdf', null)
    expect(projectApi.callsOf('host.openPath')).toEqual([{ path: '/project/report.pdf' }])
    expect(baseApi.callsOf('host.openPath')).toEqual([{ path: '/local/report.pdf' }])
    pool.setAdditionalStaged([])
    expect(pool.list.getSnapshot().byId[clientSessionKey({ kind: 'project', projectId: 7 }, 'project-session' as SessionId)]).toBeUndefined()
    pool.clear()
    expect(pool.runtimeTargetFor('project-session' as SessionId)).toBeUndefined()
  })

  it('propagates target runtime transport creation failures during Session verification', async () => {
    const ctx = new Context()
    const baseApi = new FakeApiClient()
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const baseConnection: ConnectionHandle = {
      ...connection(baseApi),
      forTarget: () => { throw new Error('runtime transport unavailable') },
    }
    const pool = createTestSessionRuntimePool(ctx, base, baseConnection, fakeRemote())
    // Unverifiable is not absent: workbench restore treats a rejection as a
    // recoverable transport failure while false would drop the pane as denied.
    await expect(pool.ensureSession({ kind: 'project', projectId: 7 }, 'unknown' as SessionId))
      .rejects.toThrow('runtime transport unavailable')
  })

  it('withdraws Session catalog ownership before stopping its connection and never falls back to another runtime', async () => {
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const baseApi = new FakeApiClient(), projectApi = new FakeApiClient()
    const id = 'shared' as SessionId
    const key = clientSessionKey({ kind: 'project', projectId: 7 }, id)
    projectApi.onList = async () => ok({ items: [{ sessionId: id, updatedAt: 1, running: false, blank: false }] })
    const description = { version: 'fixture', cwd: '/project', attachedSessions: 0, home: '/fixture', canOpenPath: true }
    const host = createSnapshotStore<typeof description | undefined>(undefined)
    const rootRead = vi.fn(() => Promise.reject(new Error('A withdrawn project cannot read the root catalog')))
    const projectRead = vi.fn(async () => ({ ok: true as const, value: { options: [{ value: 'project', name: 'Project' }] } }))
    let stopping = (): void => {}
    const project: ConnectionHandle = { ...connection(projectApi), hostDescription: host, rpc: { call: projectRead },
      start: (sinks) => {
        queueMicrotask(() => { host.set({ ...description }); sinks.onConnected?.(description) })
        return { stop: () => { stopping(); host.set(undefined) } }
      },
    }
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const root: ConnectionHandle = { ...connection(baseApi), rpc: { call: rootRead }, forTarget: () => project,
      forSession: value => pool.runtimeTargetFor(value) === undefined ? root : project,
    }
    const pool = createTestSessionRuntimePool(ctx, base, root, fakeRemote())
    const directory = new PermissionCatalogDirectory(root, pool.list)
    try {
      await pool.ensureSession({ kind: 'project', projectId: 7 }, id)
      const face = directory.forSession(key)
      const seen: unknown[] = []
      const off = face.subscribe(() => { seen.push(face.getSnapshot()) })
      expect(await face.read()).toEqual({ options: [{ value: 'project', name: 'Project' }] })
      stopping = () => {
        expect(pool.list.getSnapshot().byId[key]).toBeUndefined()
        expect(face.getSnapshot()).toBeUndefined()
      }
      pool.setAdditionalStaged([])
      expect(seen.at(-1)).toBeUndefined()
      await expect(face.read()).rejects.toThrow('no owned runtime')
      expect(rootRead).not.toHaveBeenCalled()
      await pool.ensureSession({ kind: 'project', projectId: 7 }, id)
      await vi.waitFor(() => { expect(seen.at(-1)).toEqual({ options: [{ value: 'project', name: 'Project' }] }) })
      const stopScope = pool.currentScopeList.subscribe(() => { expect(face.getSnapshot()).toBeUndefined() })
      expect(() => { pool.invalidateAccount() }).not.toThrow()
      await expect(face.read()).rejects.toThrow('no owned runtime')
      stopScope()
      off()
    } finally { stopping = () => {}; directory.dispose(); await ctx.fiber.dispose() }
  })

  it('keeps an independent reference after the workbench releases its target and closes it after the final release', async () => {
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const baseApi = new FakeApiClient()
    const projectApi = new FakeApiClient()
    const id = 'project-owned' as SessionId
    projectApi.onList = () => Promise.resolve(ok({ items: [{ sessionId: id, updatedAt: 1, running: false, blank: true }] }))
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const stop = vi.fn()
    const targetConnection: ConnectionHandle = {
      ...connection(projectApi),
      start: (sinks) => {
        queueMicrotask(() => sinks.onConnected?.({ version: 'test', cwd: '/project', attachedSessions: 0, home: '/home/test', canOpenPath: true }))
        return { stop }
      },
    }
    const pool = createTestSessionRuntimePool(ctx, base, { ...connection(baseApi), forTarget: () => targetConnection }, fakeRemote())
    try {
      const source = pool.retainInfo(id)
      const changed = vi.fn()
      const off = source.subscribe(changed)
      await pool.ensureSession({ kind: 'project', projectId: 7 }, id)
      const reference = pool.retain(id, { source: 'controllerOperation' })
      await reference.ready
      pool.setAdditionalStaged([])
      expect(stop).not.toHaveBeenCalled()
      expect(pool.binding(id)).toBe(reference.binding)
      expect(source.getSnapshot().referenceCount).toBe(1)
      reference.release()
      expect(stop).toHaveBeenCalledOnce()
      expect(source.getSnapshot().referenceCount).toBe(0)
      expect(pool.binding(id)).toBeUndefined()
      expect(pool.retainInfo(id)).toBe(source)
      expect(changed).toHaveBeenCalled()
      off()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps a management transport without creating or selecting a Session and releases only that view ownership', async () => {
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const baseApi = new FakeApiClient(), targetApi = new FakeApiClient()
    const stop = vi.fn()
    const start = vi.fn((sinks: Parameters<ConnectionHandle['start']>[0]) => {
      queueMicrotask(() => sinks.onConnected?.({ version: 'management', cwd: '/target', home: '/target', attachedSessions: 0, canOpenPath: false }))
      return { stop }
    })
    const target: ConnectionHandle = { ...connection(targetApi), start }
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, { ...connection(baseApi), forTarget: () => target }, fakeRemote())
    const prepared = Promise.withResolvers<undefined>()
    const viewClosed = Promise.withResolvers<undefined>()
    const operation = pool.usingRuntime({ kind: 'project', projectId: 7 }, new AbortController().signal, async (signal) => {
      await pool.prepareRuntime({ kind: 'project', projectId: 7 }, signal)
      prepared.resolve(undefined)
      await viewClosed.promise
    })
    try {
      await Promise.race([prepared.promise, operation])
      expect(start).toHaveBeenCalledOnce()
      expect(pool.list.getSnapshot().current).toBeUndefined()
      expect(targetApi.callsOf('session.create')).toHaveLength(0)
      pool.setAdditionalStaged([])
      expect(stop).not.toHaveBeenCalled()
      viewClosed.resolve(undefined)
      await operation
      expect(stop).toHaveBeenCalledOnce()
      expect(targetApi.callsOf('session.cancel')).toHaveLength(0)
    } finally { viewClosed.resolve(undefined); await Promise.allSettled([operation]); await ctx.fiber.dispose() }
  })

  it('retains an acquiring runtime through handshake and directory lookup while the base pane stage changes', async () => {
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const baseApi = new FakeApiClient(), projectApi = new FakeApiClient()
    const id = 'joining' as SessionId
    projectApi.onList = async () => ok({ items: [{ sessionId: id, updatedAt: 1, running: false, blank: false }] })
    const directory = Promise.withResolvers<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
    projectApi.onWorkspaceList = () => directory.promise
    let sinks: Parameters<ConnectionHandle['start']>[0] | undefined
    const stop = vi.fn()
    const target: ConnectionHandle = { ...connection(projectApi), start: (next) => { sinks = next; return { stop } } }
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, { ...connection(baseApi), forTarget: () => target }, fakeRemote())
    const discovered = Promise.withResolvers<undefined>()
    const takeover = Promise.withResolvers<undefined>()
    const admission = pool.usingRuntime({ kind: 'project', projectId: 7 }, new AbortController().signal, async (signal) => {
      expect(await pool.ensureSession({ kind: 'project', projectId: 7 }, id, signal)).toBe(true)
      discovered.resolve(undefined)
      await takeover.promise
      const reference = pool.retain(id, { source: 'controllerOperation' })
      await reference.ready
      return reference
    })
    const settled = admission.then(value => value, (error: unknown) => error)
    try {
      pool.setAdditionalStaged([])
      expect(stop).not.toHaveBeenCalled()
      await vi.waitFor(() => { expect(sinks).toBeDefined() })
      sinks?.onConnected?.({ version: 'fixture', cwd: '/project', attachedSessions: 0, home: '/fixture', canOpenPath: true })
      await vi.waitFor(() => { expect(projectApi.callsOf('workspace.list').length).toBeGreaterThan(0) })
      pool.setAdditionalStaged([])
      expect(stop).not.toHaveBeenCalled()
      directory.resolve(ok({ items: [] }))
      await discovered.promise
      pool.setAdditionalStaged([])
      expect(stop).not.toHaveBeenCalled()
      takeover.resolve(undefined)
      const reference = await admission
      expect(stop).not.toHaveBeenCalled()
      pool.setAdditionalStaged([])
      expect(stop).not.toHaveBeenCalled()
      reference.release()
      expect(stop).toHaveBeenCalledOnce()
    } finally { directory.resolve(ok({ items: [] })); takeover.resolve(undefined); await ctx.fiber.dispose(); await settled }
  })

  it.each(['cancel', 'account'] as const)('releases incomplete runtime discovery after %s withdrawal without late adoption', async (kind) => {
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const baseApi = new FakeApiClient(), projectApi = new FakeApiClient()
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const stop = vi.fn()
    const started = vi.fn(() => ({ stop }))
    const target: ConnectionHandle = { ...connection(projectApi), start: started }
    const pool = createTestSessionRuntimePool(ctx, base, { ...connection(baseApi), forTarget: () => target }, fakeRemote())
    const cancel = new AbortController()
    const pending = pool.usingRuntime({ kind: 'project', projectId: 7 }, cancel.signal,
      signal => pool.ensureSession({ kind: 'project', projectId: 7 }, 'pending' as SessionId, signal))
    const rejection = expect(pending).rejects.toThrow(kind === 'cancel' ? 'cancelled intent' : 'identity was invalidated')
    await vi.waitFor(() => { expect(started).toHaveBeenCalledOnce() })
    if (kind === 'cancel') cancel.abort(new Error('cancelled intent'))
    else pool.invalidateAccount()
    await rejection
    expect(stop).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })

  it('keeps the pending target entry across a transient reconnect', async () => {
    const ctx = new Context()
    const baseApi = new FakeApiClient()
    const projectApi = new FakeApiClient()
    projectApi.onList = () => Promise.resolve(ok({ items: [{
      sessionId: 'project-session' as SessionId,
      updatedAt: 10, running: false, blank: false, cwd: '/projects/demo',
    }] }))
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const targetConnection = connection(projectApi, (sinks) => {
      queueMicrotask(() => {
        sinks.onStateChange?.('reconnecting')
        sinks.onConnected?.({
          version: 'test', cwd: '/projects/demo', attachedSessions: 0, home: '/home/test', canOpenPath: true,
        })
      })
    })
    const baseConnection: ConnectionHandle = { ...connection(baseApi), forTarget: () => targetConnection }
    const pool = createTestSessionRuntimePool(ctx, base, baseConnection, fakeRemote())
    await expect(pool.ensureSession({ kind: 'project', projectId: 7, projectName: 'Demo' }, 'project-session' as SessionId)).resolves.toBe(true)
    expect(projectApi.callsOf('session.list')).toHaveLength(1)
  })

  it.each(['account', 'plugin'] as const)('cancels an unresolved target handshake on %s withdrawal', async (withdrawal) => {
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const api = new FakeApiClient()
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const started = Promise.withResolvers<undefined>()
    const remote = { ...connection(new FakeApiClient(), () => { started.resolve(undefined) }),
      metadataTiming: { requestTimeoutMs: 37_123, retryAfterMs: 1_000 } }
    const pool = createTestSessionRuntimePool(ctx, base, { ...connection(api), forTarget: () => remote }, fakeRemote())
    const schedule = vi.spyOn(globalThis, 'setTimeout')
    const cancel = vi.spyOn(globalThis, 'clearTimeout')
    try {
      const pending = pool.ensureSession({ kind: 'project', projectId: 7 }, 'saved' as SessionId)
      const rejected = expect(pending).rejects.toThrow(/invalidated|disposed/)
      await started.promise
      const call = schedule.mock.calls.findIndex(args => args[1] === 37_123)
      expect(call).toBeGreaterThanOrEqual(0)
      if (withdrawal === 'account') pool.invalidateAccount()
      else await ctx.fiber.dispose()
      await rejected
      expect(cancel).toHaveBeenCalledWith(schedule.mock.results[call]?.value)
    } finally { cancel.mockRestore(); schedule.mockRestore(); await ctx.fiber.dispose() }
  })

  it('retains a slow target handshake within its configured ready window', async () => {
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const baseApi = new FakeApiClient(), projectApi = new FakeApiClient()
    const id = 'slow-target' as SessionId
    projectApi.onList = async () => ok({ items: [{ sessionId: id, updatedAt: 1, running: false, blank: true }] })
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    let sinks: Parameters<ConnectionHandle['start']>[0] | undefined
    const target: ConnectionHandle = { ...connection(projectApi), metadataTiming: { requestTimeoutMs: 100_000, retryAfterMs: 1000 },
      start: (next) => { sinks = next; return { stop: () => {} } } }
    const pool = createTestSessionRuntimePool(ctx, base, { ...connection(baseApi), forTarget: () => target }, fakeRemote())
    vi.useFakeTimers()
    try {
      const attempt = pool.ensureSession({ kind: 'project', projectId: 7 }, id)
      const settled = attempt.then(value => ({ value }), (error: unknown) => ({ error }))
      await vi.advanceTimersByTimeAsync(30_001)
      expect(sinks).toBeDefined()
      sinks?.onConnected?.({ version: 'slow', cwd: '/project', attachedSessions: 0, home: '/home/test', canOpenPath: true })
      expect(await settled).toEqual({ value: true })
    } finally { vi.useRealTimers(); await ctx.fiber.dispose() }
  })

  it('releases a target runtime that stays unready past the ready window', async () => {
    const ctx = new Context()
    const baseApi = new FakeApiClient()
    const projectApi = new FakeApiClient()
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const targetConnection = connection(projectApi, (sinks) => {
      queueMicrotask(() => sinks.onStateChange?.('reconnecting'))
    })
    const baseConnection: ConnectionHandle = { ...connection(baseApi), forTarget: () => targetConnection }
    const pool = createTestSessionRuntimePool(ctx, base, baseConnection, fakeRemote())
    vi.useFakeTimers()
    try {
      const attempt = pool.ensureSession({ kind: 'project', projectId: 7, projectName: 'Demo' }, 'project-session' as SessionId)
      const rejection = expect(attempt).rejects.toThrow('target runtime connection unavailable')
      await vi.advanceTimersByTimeAsync(60_000)
      await rejection
      expect(pool.runtimeTargetFor('project-session' as SessionId)).toBeUndefined()
    } finally {
      vi.useRealTimers()
      await ctx.fiber.dispose()
    }
  })

  it('heals a nameless project target when a later descriptor carries the name', async () => {
    const ctx = new Context()
    const baseApi = new FakeApiClient()
    const projectApi = new FakeApiClient()
    projectApi.onCreate = () => Promise.resolve(ok({ sessionId: 'created' as SessionId }))
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const targetConnection = connection(projectApi, (sinks) => {
      queueMicrotask(() => sinks.onConnected?.({
        version: 'test', cwd: '/projects/demo', attachedSessions: 0, home: '/home/test', canOpenPath: true,
      }))
    })
    const baseConnection: ConnectionHandle = { ...connection(baseApi), forTarget: () => targetConnection }
    const pool = createTestSessionRuntimePool(ctx, base, baseConnection, fakeRemote())

    const created = await pool.createSession({ kind: 'project', projectId: 7 })
    expect(created).toBe(clientSessionKey({ kind: 'project', projectId: 7 }, 'created' as SessionId))
    expect(projectApi.callsOf('session.create')).toHaveLength(1)
    expect(pool.runtimeTargetFor('created' as SessionId)).toEqual({ kind: 'project', projectId: 7 })
    expect(pool.list.getSnapshot().byId[clientSessionKey({ kind: 'project', projectId: 7 }, 'created' as SessionId)]?.workspaceName).toBeUndefined()

    await expect(pool.ensureSession({ kind: 'project', projectId: 7, projectName: 'Demo' }, 'created' as SessionId)).resolves.toBe(true)
    expect(pool.runtimeTargetFor('created' as SessionId)).toEqual({ kind: 'project', projectId: 7, projectName: 'Demo' })
    expect(pool.list.getSnapshot().byId[clientSessionKey({ kind: 'project', projectId: 7 }, 'created' as SessionId)]?.workspaceName).toBe('Demo')
  })

  it('stamps the project name on sessions created through a name-bearing target', async () => {
    const ctx = new Context()
    const baseApi = new FakeApiClient()
    const projectApi = new FakeApiClient()
    projectApi.onCreate = () => Promise.resolve(ok({ sessionId: 'created' as SessionId }))
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const targetConnection = connection(projectApi, (sinks) => {
      queueMicrotask(() => sinks.onConnected?.({
        version: 'test', cwd: '/projects/demo', attachedSessions: 0, home: '/home/test', canOpenPath: true,
      }))
    })
    const baseConnection: ConnectionHandle = { ...connection(baseApi), forTarget: () => targetConnection }
    const pool = createTestSessionRuntimePool(ctx, base, baseConnection, fakeRemote())

    await pool.createSession({ kind: 'project', projectId: 7, projectName: 'Demo' })
    expect(pool.list.getSnapshot().byId[clientSessionKey({ kind: 'project', projectId: 7 }, 'created' as SessionId)]).toMatchObject({ projectId: 7, workspaceName: 'Demo' })
  })

  it('keeps base-runtime sessions on the base connection with no rerouted target', async () => {
    const ctx = new Context()
    const baseApi = new FakeApiClient()
    baseApi.onList = () => Promise.resolve(ok({ items: [{
      sessionId: 'base-session' as SessionId,
      updatedAt: 1, running: false, blank: false, cwd: '/home/test',
    }] }))
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    await base.refresh()
    const baseConnection = connection(baseApi)
    const pool = createTestSessionRuntimePool(ctx, base, baseConnection, fakeRemote())
    expect(pool.runtimeTargetFor('base-session' as SessionId)).toBeUndefined()
    expect(pool.runtimeIdentityFor('base-session' as SessionId)).toEqual({ kind: 'personal' })
    pool.setBaseRuntimeTarget({ kind: 'project', projectId: 17 })
    expect(pool.runtimeTargetFor('base-session' as SessionId)).toBeUndefined()
    expect(pool.runtimeIdentityFor('base-session' as SessionId)).toEqual({ kind: 'project', projectId: 17 })
    expect(pool.runtimeIdentityFor('unknown' as SessionId)).toBeUndefined()
  })

  it("keeps an archived base session's summary reachable through archivedById", async () => {
    const ctx = new Context()
    const baseApi = new FakeApiClient()
    const id = 'archived-session' as SessionId
    baseApi.onList = () => Promise.resolve(ok({ items: [{
      sessionId: id, updatedAt: 1, running: false, blank: false, cwd: '/home/test',
    }] }))
    baseApi.onWorkspaceList = () => Promise.resolve(ok({ items: [], archivedSessionIds: [id] }))
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(baseApi), fakeRemote())
    pool.handleConnected({ version: 'test', cwd: '/home/test', attachedSessions: 0, home: '/home/test', canOpenPath: true },
      new WorkspaceRuntime(ctx, baseApi, pool).handleConnected())
    await vi.waitFor(() => { expect(pool.list.getSnapshot().archivedById[clientSessionKey({ kind: 'personal' }, id)]?.id).toBe(clientSessionKey({ kind: 'personal' }, id)) })
    expect(pool.list.getSnapshot().byId[id]).toBeUndefined()
    expect(pool.list.getSnapshot().ids).not.toContain(id)
  })

  it('deselects a runtime selection that the archive baseline masks', async () => {
    const ctx = new Context()
    const baseApi = new FakeApiClient()
    const id = 'archived-session' as SessionId
    const key = clientSessionKey({ kind: 'personal' }, id)
    baseApi.onList = () => Promise.resolve(ok({ items: [{
      sessionId: id, updatedAt: 1, running: false, blank: false, cwd: '/home/test',
    }] }))
    baseApi.onWorkspaceList = () => Promise.resolve(ok({ items: [], archivedSessionIds: [id] }))
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    await base.refresh()
    const pool = createTestSessionRuntimePool(ctx, base, connection(baseApi), fakeRemote())
    base.open(id)
    expect(base.list.getSnapshot().current).toBe(id)
    pool.handleConnected({ version: 'test', cwd: '/home/test', attachedSessions: 0, home: '/home/test', canOpenPath: true },
      new WorkspaceRuntime(ctx, baseApi, pool).handleConnected())
    // The mask alone hides the row; the owner must also deselect or the
    // persisted selection remounts the archived session on the next reload.
    await vi.waitFor(() => { expect(base.list.getSnapshot().current).toBeUndefined() })
    expect(pool.list.getSnapshot().current).toBeUndefined()
    expect(pool.list.getSnapshot().archivedById[key]?.id).toBe(key)
  })

  it('re-projects the archived partition on an archived-sessions-changed frame within one generation', async () => {
    const ctx = new Context()
    const baseApi = new FakeApiClient()
    const id = 'session-1' as SessionId
    const key = clientSessionKey({ kind: 'personal' }, id)
    baseApi.onList = () => Promise.resolve(ok({ items: [{
      sessionId: id, updatedAt: 1, running: false, blank: false, cwd: '/home/test',
    }] }))
    baseApi.onWorkspaceList = () => Promise.resolve(ok({ items: [], archivedSessionIds: [] }))
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(baseApi), fakeRemote())
    pool.handleConnected({ version: 'test', cwd: '/home/test', attachedSessions: 0, home: '/home/test', canOpenPath: true },
      new WorkspaceRuntime(ctx, baseApi, pool).handleConnected())
    await vi.waitFor(() => { expect(pool.list.getSnapshot().ids).toEqual([key]) })

    pool.handleHostEnvelope({ rpcId: 'frame-1' as never, payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [id], archiveRevision: 1 } })
    expect(pool.list.getSnapshot().ids).toEqual([])
    expect(pool.list.getSnapshot().archivedById[key]?.id).toBe(key)

    pool.handleHostEnvelope({ rpcId: 'frame-2' as never, payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [], archiveRevision: 2 } })
    expect(pool.list.getSnapshot().ids).toEqual([key])
    expect(pool.list.getSnapshot().archivedById[key]).toBeUndefined()
  })

  it('fans a search out to every established target and re-keys each hit', async () => {
    const ctx = new Context()
    const baseApi = new FakeApiClient()
    const projectApi = new FakeApiClient()
    const projectSession = 'project-hit' as SessionId
    projectApi.onList = () => Promise.resolve(ok({ items: [{
      sessionId: projectSession, updatedAt: 1, running: false, blank: false, cwd: '/projects/demo',
    }] }))
    baseApi.onSearch = () => Promise.resolve(ok({ items: [{ sessionId: 'base-hit' as SessionId, snippet: 'b' }], hasMore: false }))
    projectApi.onSearch = () => Promise.resolve(ok({ items: [{ sessionId: projectSession, snippet: 'p' }], hasMore: true }))
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const targetConnection = connection(projectApi, (sinks) => {
      queueMicrotask(() => sinks.onConnected?.({
        version: 'test', cwd: '/projects/demo', attachedSessions: 0, home: '/home/test', canOpenPath: true,
      }))
    })
    const pool = createTestSessionRuntimePool(ctx, base, { ...connection(baseApi), forTarget: () => targetConnection }, fakeRemote())
    await pool.ensureSession({ kind: 'project', projectId: 7 }, projectSession)

    const result = await pool.search('hit', new AbortController().signal)
    expect(result.ok && result.value.items.map(item => item.sessionId)).toEqual([
      clientSessionKey({ kind: 'personal' }, 'base-hit' as SessionId),
      clientSessionKey({ kind: 'project', projectId: 7 }, projectSession),
    ])
    expect(result.ok && result.value.hasMore).toBe(true)
  })

  it.each(['failure', 'cancel'] as const)('publishes a fast computer before a delayed %s without opening other Runtimes', async (outcome) => {
    const ctx = new Context(), baseApi = new FakeApiClient(), remoteApi = new FakeApiClient()
    const id = 'same-hit' as SessionId, target = { kind: 'project' as const, projectId: 7, nodeName: 'Slow computer' }
    const held = deferred<Awaited<ReturnType<FakeApiClient['onSearch']>>>()
    baseApi.onSearch = async () => ok({ items: [{ sessionId: id, snippet: 'fast' }], hasMore: false })
    remoteApi.onSearch = () => held.promise
    remoteApi.onList = async () => ok({ items: [{ sessionId: id, updatedAt: 1, running: false, blank: false }] })
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const forTarget = vi.fn(() => connection(remoteApi, (sinks) =>{  queueMicrotask(() => sinks.onConnected?.({
      version: 'test', cwd: '/project', home: '/home', canOpenPath: false, attachedSessions: 0,
    })) }))
    const pool = createTestSessionRuntimePool(ctx, base, { ...connection(baseApi), forTarget }, fakeRemote())
    const controller = new AbortController(), progress = vi.fn()
    let work: ReturnType<typeof pool.search> | undefined
    try {
      await pool.ensureSession(target, id)
      const opened = forTarget.mock.calls.length
      work = pool.search('hit', controller.signal, progress)
      const settled = work.catch((error: unknown) => error)
      await vi.waitFor(() => { expect(progress).toHaveBeenLastCalledWith({ items: [
        { sessionId: clientSessionKey({ kind: 'personal' }, id), snippet: 'fast' },
      ], hasMore: false, targets: [
        { runtime: { kind: 'personal' }, status: 'ready' }, { runtime: target, status: 'pending' },
      ] }) })
      expect(forTarget).toHaveBeenCalledTimes(opened)
      const count = progress.mock.calls.length
      if (outcome === 'cancel') controller.abort(new Error('Superseded query'))
      held.resolve(err({ code: 'internal', message: 'Offline computer', details: {} }))
      const result = await settled
      if (outcome === 'cancel') {
        expect(result).toBeInstanceOf(Error)
        expect(progress).toHaveBeenCalledTimes(count)
      } else {
        expect(result).toMatchObject({ ok: true, value: { items: [{ snippet: 'fast' }] } })
        expect(progress.mock.calls.at(-1)?.[0]).toMatchObject({ targets: [{ status: 'ready' }, { status: 'error' }] })
      }
    } finally {
      controller.abort()
      held.resolve(ok({ items: [], hasMore: false }))
      await work?.catch(() => {})
      await ctx.fiber.dispose()
    }
  })
})

describe('SessionRuntimePool Workspace resources', () => {
  it.each([401, 403, 'rpc'] as const)('withdraws all base-owned sessions before reloading on explicit authorization loss (%s)', async (failure) => {
    const ctx = new Context()
    await ctx.plugin(() => {}).await()
    const api = new FakeApiClient()
    const id = 'private' as SessionId
    const key = clientSessionKey({ kind: 'project', projectId: 7 }, id)
    api.onList = async () => ok({ items: [{ sessionId: id, title: 'Private content', updatedAt: 1, running: false, blank: false }] })
    const base = new SessionRuntime(ctx, api, fakeRemote(), undefined, { provideService: false })
    const invalidate = vi.fn(() => {
      expect(pool.list.getSnapshot().ids).toEqual([])
      expect(pool.binding(key)).toBeUndefined()
    })
    const pool = createTestSessionRuntimePool(ctx, base, { ...connection(api), invalidatePrincipal: invalidate }, fakeRemote())
    try {
      pool.handleConnected({ version: 'test', cwd: '/project', home: '/home', canOpenPath: false, attachedSessions: 0, runtimeTarget: { kind: 'project', projectId: 7 } })
      await vi.waitFor(() => { expect(pool.list.getSnapshot().ids).toEqual([key]) })
      pool.open(key)
      expect(pool.binding(key)).toBeDefined()
      pool.handleConnectionFailure({ kind: 'transport', error: new Error('Connection downlink ended'), diagnostic: {
        clientGeneration: 1, source: 'mux', cause: 'stream-eof', phase: 'connected', elapsedMs: 100,
      } })
      expect(pool.binding(key)).toBeDefined()
      expect(pool.list.getSnapshot().ids).toEqual([key])
      expect(invalidate).not.toHaveBeenCalled()
      pool.handleConnectionFailure({ kind: 'transport', error: Object.assign(new Error('temporary'), { status: 503 }) })
      pool.handleDisconnected()
      expect(pool.binding(key)).toBeDefined()
      expect(invalidate).not.toHaveBeenCalled()
      pool.handleConnectionFailure(failure === 'rpc'
        ? { kind: 'rpc', error: { code: 'collaboration-forbidden', message: 'Denied', details: { sessionId: id, action: 'read', reason: 'not-member' } } }
        : { kind: 'transport', error: Object.assign(new Error('Denied'), { status: failure }) })
      expect(invalidate).toHaveBeenCalledOnce()
      pool.handleConnected({ version: 'late', cwd: '/project', home: '/home', canOpenPath: false, attachedSessions: 0 })
      expect(pool.list.getSnapshot().ids).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  const workspaceFiles = { maxBytes: 1024, maxLines: 100, maxEntries: 100, maxResources: 8 }
  function description(withFiles = true) {
    return {
      version: 'test', cwd: '/projects/demo', attachedSessions: 0, home: '/home/test', canOpenPath: true,
      ...(withFiles ? { workspaceFiles } : {}),
    } as never
  }

  it('routes change frames to the owning target, revalidates on reconnect, and clears revoked content', async () => {
    const ctx = new Context()
    const registry = new WorkspaceResourceRegistry()
    ctx.provide('workspaceResources', registry)
    const baseApi = new FakeApiClient()
    const projectApi = new FakeApiClient()
    projectApi.onList = () => Promise.resolve(ok({ items: [{
      sessionId: 'project-session' as SessionId,
      updatedAt: 10, running: false, blank: false, cwd: '/projects/demo',
    }] }))
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    let sinks!: Parameters<ConnectionHandle['start']>[0]
    const targetConnection = connection(projectApi, (s) => {
      sinks = s
      queueMicrotask(() => s.onConnected?.(description()))
    })
    const baseConnection: ConnectionHandle = { ...connection(baseApi), forTarget: () => targetConnection }
    const pool = createTestSessionRuntimePool(ctx, base, baseConnection, fakeRemote())
    const target: WorkspaceResourceTarget = { kind: 'project', projectId: 7 }
    await expect(pool.ensureSession({ kind: 'project', projectId: 7, projectName: 'Demo' }, 'project-session' as SessionId)).resolves.toBe(true)
    expect(registry.hasProvider(target)).toBe(true)

    const sessionId = 'project-session' as SessionId
    const key = clientSessionKey({ kind: 'project', projectId: 7 }, sessionId)
    const request = { runtimeTarget: target, sessionId: key, path: 'a.txt', address: workspaceResourceAddress(key, 'a.txt') }
    const release = registry.pin(request)
    const source = registry.source(request)
    await vi.waitFor(() => { expect(source.getSnapshot().status).toBe('live') })
    const retained = source.getSnapshot()
    sinks.onFailure?.({ kind: 'transport', error: new Error('Connection downlink ended'), diagnostic: {
      clientGeneration: 1, source: 'host', cause: 'stream-eof', phase: 'connected', elapsedMs: 100,
      closeCode: 1000, wasClean: true,
    } })
    expect(source.getSnapshot()).toBe(retained)
    expect(registry.hasProvider(target)).toBe(true)
    expect(pool.list.getSnapshot().ids).toContain(key)

    sinks.onHostEnvelope?.({ rpcId: 'frame-1' as never, payload: { type: 'host/workspace-file-changed', sessionId, path: 'a.txt', present: true, version: 'v9' } })
    expect(source.getSnapshot()).toMatchObject({ value: { changed: true } })

    sinks.onStateChange?.('reconnecting')
    expect(source.getSnapshot().status).toBe('failed')

    sinks.onConnected?.(description())
    await vi.waitFor(() => { expect(source.getSnapshot()).toMatchObject({ status: 'live' }) })

    sinks.onFailure?.({ kind: 'rpc', error: { code: 'collaboration-forbidden', message: 'denied', details: { sessionId, action: 'read', reason: 'not-member' } } })
    expect(source.getSnapshot()).toMatchObject({ status: 'failed', error: { code: 'access-revoked' } })
    expect(source.getSnapshot().value).toBeUndefined()
    release()
  })

  it('registers no provider when the handshake omits Workspace files', async () => {
    const ctx = new Context()
    const registry = new WorkspaceResourceRegistry()
    ctx.provide('workspaceResources', registry)
    const baseApi = new FakeApiClient()
    const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
    const pool = createTestSessionRuntimePool(ctx, base, connection(baseApi), fakeRemote())
    pool.handleConnected(description(false))
    await Promise.resolve()
    expect(registry.hasProvider({ kind: 'base' })).toBe(false)
  })
})

it('retains four colliding Host IDs with independent scopes, payloads, holds, and event ownership', async () => {
  const ctx = new Context()
  await ctx.plugin(() => {}).await()
  const id = 'same-session' as SessionId
  const targets = [{ kind: 'personal' as const }, ...[7, 8, 9].map(projectId => ({ kind: 'project' as const, projectId }))]
  const apis = targets.map((_target, index) => {
    const api = new FakeApiClient()
    api.onList = () => Promise.resolve(ok({ items: [{ sessionId: id, title: `runtime ${index}`, updatedAt: 1, blank: false, running: false }] }))
    return api
  })
  const dispatch = vi.fn()
  const forTarget = vi.fn(() => ({ $dispatch: dispatch }))
  ctx.provide('remote', { $dispatch: dispatch, $forTarget: forTarget } as never)
  const handles = apis.map(api => connection(api, (sinks) =>{  queueMicrotask(() => sinks.onConnected?.({
    version: 'test', cwd: '/workspace', home: '/home/test', attachedSessions: 0, canOpenPath: true,
  })) }))
  const baseApi = apis[0]!
  const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
  const pool = createTestSessionRuntimePool(ctx, base, { ...handles[0]!,
    forTarget: target => handles[targets.findIndex(candidate => JSON.stringify(candidate) === JSON.stringify(target))]!,
  }, fakeRemote())
  try {
    await base.refresh()
    for (const target of targets.slice(1)) await pool.ensureSession(target, id)
    const keys = targets.map(target => clientSessionKey(target, id))
    expect(pool.list.getSnapshot().ids).toEqual(keys)
    expect(() =>{  pool.open(id) }).toThrow('Ambiguous Session ID')
    pool.setAdditionalStaged(keys)
    const bindings = keys.map(key => pool.binding(key)!)
    expect(new Set(bindings.map(binding => binding.ctx)).size).toBe(4)
    for (const [index, key] of keys.entries()) {
      pool.open(key)
      const binding = bindings[index]!
      expect(pool.scopeOf(binding.ctx)).toBe(key)
      expect(binding.session.getSnapshot().sessionId).toBe(key)
      expect(pool.sessionOf(binding.ctx)).toBe(binding.session)
      expect(pool.provideInfoFor(key)?.sessionId).toBe(key)
      await binding.session.rename(`renamed ${index}`)
      expect(apis[index]!.callsOf('session.rename').at(-1)).toMatchObject({ sessionId: id, title: `renamed ${index}` })
    }
    pool.dispatchRemoteEvent('agent-preset/selected', [id, 'plain'], targets[2])
    expect(forTarget).toHaveBeenLastCalledWith(targets[2])
    expect(dispatch).toHaveBeenLastCalledWith('agent-preset/selected', [keys[2], 'plain'])
    const activation = { sessionId: id, goal: { id: 'g-1', revision: 1, activation: 'disarmed' } }
    for (const [index, target] of targets.entries()) {
      pool.dispatchRemoteEvent('goal/activation-changed', [activation], target)
      expect(dispatch).toHaveBeenLastCalledWith('goal/activation-changed', [{ ...activation, sessionId: keys[index] }])
      pool.dispatchRemoteEvent('goal/activation-changed', [{ sessionId: id, goal: undefined }], target)
      expect(dispatch).toHaveBeenLastCalledWith('goal/activation-changed', [{ sessionId: keys[index], goal: undefined }])
    }
    expect(activation.sessionId).toBe(id)
    expect(() =>{  pool.openSubagent({ parentSessionId: keys[0]!, childSessionId: keys[1]!, mode: 'continuable' }) }).toThrow('another runtime')
    pool.setAdditionalStaged([keys[0]!, keys[2]!, keys[3]!])
    expect(pool.binding(keys[1]!)).toBeUndefined()
    expect(pool.binding(keys[2]!)).toBe(bindings[2])
  } finally { await ctx.fiber.dispose() }
})

it('forwards pooled job reads and kills to the owner runtime under the original Session ID', async () => {
  const ctx = new Context()
  const baseApi = new FakeApiClient()
  const projectApi = new FakeApiClient()
  projectApi.onList = () => Promise.resolve(ok({ items: [{
    sessionId: 'project-session' as SessionId,
    updatedAt: 10,
    running: false,
    blank: false,
    cwd: '/projects/demo',
  }] }))
  const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
  const targetConnection = connection(projectApi, (sinks) => {
    queueMicrotask(() => sinks.onConnected?.({
      version: 'test', cwd: '/projects/demo', attachedSessions: 0, home: '/home/test', canOpenPath: true,
    }))
  })
  const pool = createTestSessionRuntimePool(ctx, base, { ...connection(baseApi), forTarget: () => targetConnection }, fakeRemote())
  try {
    const target = { kind: 'project' as const, projectId: 7 }
    await expect(pool.ensureSession(target, 'project-session' as SessionId)).resolves.toBe(true)
    const key = clientSessionKey(target, 'project-session' as SessionId)
    await pool.killJob(key, 'bash-1' as never)
    expect(projectApi.callsOf('jobs.kill').at(-1)).toMatchObject({ sessionId: 'project-session', jobId: 'bash-1' })
    expect(baseApi.callsOf('jobs.kill')).toHaveLength(0)
    const release = pool.observeJob(key, 'bash-1' as never)
    await vi.waitFor(() => {
      expect(projectApi.callsOf('jobs.output').at(-1)).toMatchObject({ sessionId: 'project-session', jobId: 'bash-1' })
    })
    release()
    expect(baseApi.callsOf('jobs.output')).toHaveLength(0)
    // The observed view lands under its runtime-scoped key, not the bare job id.
    await vi.waitFor(() => { expect(pool.list.getSnapshot().observedJobs['project:7:bash-1']).toBeDefined() })
    expect(pool.list.getSnapshot().observedJobs['bash-1']).toBeUndefined()
  } finally { await ctx.fiber.dispose() }
})

it('starts workspace.list concurrently with session.list when a target runtime connects', async () => {
  const ctx = new Context()
  const baseApi = new FakeApiClient()
  const projectApi = new FakeApiClient()
  const listGate = deferred<Awaited<ReturnType<FakeApiClient['onList']>>>()
  const workspaceGate = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceList']>>>()
  projectApi.onList = () => listGate.promise
  projectApi.onWorkspaceList = () => workspaceGate.promise
  const base = new SessionRuntime(ctx, baseApi, fakeRemote(), undefined, { provideService: false })
  const targetConnection = connection(projectApi, (sinks) => {
    queueMicrotask(() => sinks.onConnected?.({
      version: 'test', cwd: '/projects/parallel', attachedSessions: 0, home: '/home/test', canOpenPath: true,
    }))
  })
  const pool = createTestSessionRuntimePool(ctx, base, { ...connection(baseApi), forTarget: () => targetConnection }, fakeRemote())
  try {
    const target = { kind: 'project' as const, projectId: 19 }
    const ready = pool.prepareRuntime(target, new AbortController().signal)
    await vi.waitFor(() => {
      expect(projectApi.callsOf('session.list')).toHaveLength(1)
      // Workspace baseline starts immediately without waiting for session.list to settle.
      expect(projectApi.callsOf('workspace.list')).toHaveLength(1)
    })
    listGate.resolve(ok({ items: [{ sessionId: 's-parallel' as SessionId, updatedAt: 1, running: false, blank: false }] }))
    await ready
    workspaceGate.resolve(ok({ items: [], archivedSessionIds: ['s-parallel' as SessionId] }))
    await vi.waitFor(() => {
      const key = clientSessionKey(target, 's-parallel' as SessionId)
      expect(pool.list.getSnapshot().archivedById[key]?.id).toBe(key)
    })
  } finally {
    listGate.resolve(ok({ items: [] }))
    workspaceGate.resolve(ok({ items: [] }))
    await ctx.fiber.dispose()
  }
})
