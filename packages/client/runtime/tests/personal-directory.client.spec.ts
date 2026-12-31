import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { clientSessionKey } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { SessionId, WorkspaceView } from '@deepseek-ai/dsh-api-remotes/client'
import { SessionRuntime } from '../src/client/sessions/service.ts'
import type { SessionRuntimeTarget } from '../src/client/contract/sessions.ts'
import { createTestSessionRuntimePool } from './session-pool-fixture.client.ts'
import { WorkspaceRuntime } from '../src/client/workspaces/service.ts'
import { createSnapshotStore } from '../src/client/contract/store.ts'
import { ProjectUiPolicyRuntime } from '../src/client/project-policy.ts'
import { installPersonalDirectory, type PersonalRuntimeDirectory } from '../src/client/personal-directory.ts'
import { ConversationIntents } from '../src/client/conversation-intents.ts'
import { GatewayEntryRequests } from '../src/client/entry-requests.ts'
import { FakeApiClient, deferred, err, fakeRemote, ok } from './fake-api.client.ts'

afterEach(() => { vi.unstubAllGlobals() })

const target = (n: number) => ({ kind: 'personal' as const,
  runtimeId: `10000000-0000-4000-8000-${String(n).padStart(12, '0')}` as never,
  nodeId: `20000000-0000-4000-8000-${String(n).padStart(12, '0')}` as never, nodeName: `Computer ${n}` })
const workspace: WorkspaceView = { workspaceId: 'workspace' as never, path: '/work/project', title: 'Project', sessionIds: [],
  createdAt: '2026-10-30T00:00:00.000Z', updatedAt: '2026-10-30T00:00:00.000Z' }
const group = (n: number): PersonalRuntimeDirectory => ({ runtime: target(n), status: 'active', observedState: 'stopped',
  syncedAt: workspace.createdAt, items: [workspace] })

async function fixture() {
  const ctx = new Context()
  await ctx.plugin(() => {}).await()
  const deployment = createSnapshotStore({ phase: 'ready', showComputer: true, aggregateComputers: true })
  ctx.provide('deploymentContext', { ...deployment } as never)
  const api = new FakeApiClient(), remoteApi = new FakeApiClient()
  const hostDescription = createSnapshotStore<ReturnType<ConnectionHandle['hostDescription']['getSnapshot']>>(undefined)
  const handle = (owned: FakeApiClient): ConnectionHandle => ({ metadataTiming: { requestTimeoutMs: 15000, retryAfterMs: 10000 }, api: owned, isLoopback: false, interactions: 'none', hostDescription,
    state: { getSnapshot: () => undefined, subscribe: () => () => {} },
    rpc: { call: () => Promise.reject(new Error('Unexpected Remote call')) }, reconnect: () => {},
    start: (sinks) => {
      queueMicrotask(() => sinks.onConnected?.({ version: 'test', cwd: '/work', attachedSessions: 0, home: '/home/test', canOpenPath: true }))
      return { stop: () => {} }
    } })
  const forTarget = vi.fn((_target: SessionRuntimeTarget) => handle(remoteApi))
  const connection = { ...handle(api), forTarget }
  ctx.provide('connection', connection)
  const base = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { provideService: false })
  const sessions = createTestSessionRuntimePool(ctx, base, connection, fakeRemote(api))
  sessions.setBaseRuntimeTarget(target(1))
  const workspaces = new WorkspaceRuntime(ctx, api, sessions)
  return { ctx, api, remoteApi, connection, hostDescription, forTarget, base, sessions, workspaces, deployment }
}

it('lists twenty authorized computers and colliding Host ids without opening any target transport', async () => {
  const f = await fixture()
  try {
    const groups = Array.from({ length: 20 }, (_, index) => group(index + 1))
    const raw = 'same-host-id' as SessionId
    const rows = groups.map(item => ({ id: clientSessionKey(item.runtime, raw), runtime: item.runtime,
      title: item.runtime.nodeName, displayTitle: item.runtime.nodeName, updatedAt: 1, running: false, blank: false }))
    f.sessions.installPersonalDirectory(rows, true)
    f.workspaces.installPersonalDirectory(groups, target(1).runtimeId)
    expect(f.forTarget).not.toHaveBeenCalled()
    expect(f.sessions.currentScopeList.getSnapshot().ids).toHaveLength(20)
    expect(new Set(f.sessions.currentScopeList.getSnapshot().ids).size).toBe(20)
    expect(f.workspaces.list.getSnapshot().computerGroups).toHaveLength(20)
    f.workspaces.setDirectoryState('error')
    expect(f.workspaces.list.getSnapshot().computerGroups).toHaveLength(20)
  } finally { await f.ctx.fiber.dispose() }
})

it('creates and keeps the selected foreign conversation under its own Runtime and Workspace', async () => {
  const f = await fixture(), raw = 'created-on-b' as SessionId
  f.remoteApi.onCreate = async () => ok({ sessionId: raw })
  try {
    f.sessions.installPersonalDirectory([], true)
    f.workspaces.installPersonalDirectory([group(1), group(2)], target(1).runtimeId)
    const foreign = f.workspaces.list.getSnapshot().items[0]!
    f.workspaces.startSession(foreign.workspaceId)
    const id = clientSessionKey(target(2), raw)
    await vi.waitFor(() => { expect(f.sessions.list.getSnapshot().current).toBe(id) })
    expect(f.remoteApi.callsOf('session.create')).toEqual([{ workspaceId: workspace.workspaceId }])
    expect(f.api.callsOf('session.create')).toEqual([])
    expect(f.sessions.runtimeIdentityFor(id)).toMatchObject({ runtimeId: target(2).runtimeId, nodeName: 'Computer 2' })
  } finally { await f.ctx.fiber.dispose() }
})

it('computer creation attaches the exact foreign Workspace even when Host workspace ids collide', async () => {
  const f = await fixture(), raw = 'computer-new-on-b' as SessionId
  try {
    f.remoteApi.onWorkspaceList = async () => ok({ items: [workspace], archivedSessionIds: [], pinnedSessionIds: [], archiveRevision: 0 })
    f.workspaces.installPersonalDirectory([group(1), group(2), group(3)], target(1).runtimeId)
    const foreign = f.workspaces.list.getSnapshot().items.find(item =>
      f.workspaces.runtimeForWorkspace(item.workspaceId)?.runtimeId === target(2).runtimeId)!
    f.remoteApi.onCreate = async () => ok({ sessionId: raw })
    const id = await f.sessions.usingRuntime(target(2), new AbortController().signal, async (signal) => {
      const created = await f.workspaces.createRuntimeSession(target(2), foreign.workspaceId, signal, undefined, { agentPreset: 'cordis' })
      expect(f.sessions.list.getSnapshot().byId[created]?.workspaceId).toBe(foreign.workspaceId)
      return created
    })
    expect(id).toBe(clientSessionKey(target(2), raw))
    expect(f.remoteApi.callsOf('session.create')).toEqual([{ workspaceId: workspace.workspaceId, agentPreset: 'cordis' }])
    expect(f.api.callsOf('session.create')).toEqual([])
    await expect(f.workspaces.createRuntimeSession(target(3), foreign.workspaceId)).rejects.toThrow('another Runtime')
    expect(f.remoteApi.callsOf('session.create')).toHaveLength(1)
  } finally { await f.ctx.fiber.dispose() }
})

it('an empty computer registers its own default directory before creating its conversation', async () => {
  const f = await fixture(), raw = 'default-on-b' as SessionId
  try {
    f.remoteApi.onDescribe = async () => ok({ version: 'test', cwd: '/computer-b/home', home: '/computer-b/home', attachedSessions: 0, canOpenPath: false })
    f.remoteApi.onWorkspaceCreate = async () => ok({ workspace: { ...workspace, path: '/computer-b/home' }, created: true })
    f.remoteApi.onWorkspaceList = async () => ok({ items: [{ ...workspace, path: '/computer-b/home' }], archivedSessionIds: [], pinnedSessionIds: [], archiveRevision: 0 })
    f.remoteApi.onCreate = async () => ok({ sessionId: raw })
    f.workspaces.installPersonalDirectory([{ ...group(2), items: [] }], target(1).runtimeId)
    const id = await f.sessions.usingRuntime(target(2), new AbortController().signal,
      signal => f.workspaces.createRuntimeSession(target(2), undefined, signal))
    expect(id).toBe(clientSessionKey(target(2), raw))
    expect(f.remoteApi.callsOf('workspace.create')).toEqual([{ path: '/computer-b/home' }])
    expect(f.remoteApi.callsOf('session.create')).toEqual([{ workspaceId: workspace.workspaceId }])
    expect(f.api.callsOf('workspace.create')).toEqual([])
    expect(f.workspaces.list.getSnapshot().items.some(item => item.path === '/computer-b/home')).toBe(true)
  } finally { await f.ctx.fiber.dispose() }
})

it('creates in a bootstrap Workspace before the personal directory has loaded', async () => {
  const f = await fixture(), raw = 'local-before-directory' as SessionId
  try {
    f.hostDescription.set({ version: 'test', cwd: '/work', attachedSessions: 0, home: '/home/test',
      canOpenPath: true, runtimeTarget: target(1) })
    f.api.onWorkspaceList = async () => ok({ items: [workspace] })
    f.api.onCreate = async () => ok({ sessionId: raw })
    void f.workspaces.handleConnected()
    await Promise.all([f.workspaces.refresh(), f.base.refresh()])
    const created = await f.workspaces.createRuntimeSession(target(1), workspace.workspaceId)
    expect(created).toBe(clientSessionKey(target(1), raw))
    expect(f.api.callsOf('session.create')).toEqual([{ workspaceId: workspace.workspaceId }])
    expect(f.remoteApi.callsOf('session.create')).toEqual([])
    expect(f.forTarget).not.toHaveBeenCalled()
  } finally { await f.ctx.fiber.dispose() }
})

it('cancelled default-directory registration and refused Workspace creation leave the current conversation untouched', async () => {
  const f = await fixture(), controller = new AbortController()
  try {
    const held = deferred<Awaited<ReturnType<FakeApiClient['onWorkspaceCreate']>>>()
    f.remoteApi.onWorkspaceCreate = () => held.promise
    const pending = f.workspaces.createRuntimeSession(target(2), undefined, controller.signal)
    await vi.waitFor(() => { expect(f.remoteApi.callsOf('workspace.create')).toHaveLength(1) })
    controller.abort(new Error('navigation superseded'))
    held.resolve(ok({ workspace, created: true }))
    await expect(pending).rejects.toThrow('navigation superseded')
    expect(f.remoteApi.callsOf('session.create')).toEqual([])
    f.remoteApi.onWorkspaceCreate = async () => err({ code: 'collaboration-forbidden', message: 'Computer use revoked', details: { action: 'write', reason: 'forbidden' } })
    await expect(f.workspaces.createRuntimeSession(target(2))).rejects.toMatchObject({ rpcError: { code: 'collaboration-forbidden' } })
    expect(f.remoteApi.callsOf('session.create')).toEqual([])
    expect(f.sessions.list.getSnapshot().current).toBeUndefined()
  } finally { await f.ctx.fiber.dispose() }
})

it('renames a foreign Workspace through its exact target and rejects a cross-Runtime reorder', async () => {
  const f = await fixture()
  f.remoteApi.onWorkspaceRename = async () => ok({ workspace: { ...workspace, title: 'Renamed on B' } })
  try {
    f.workspaces.installPersonalDirectory([group(1), group(2), group(3)], target(1).runtimeId)
    const [b, c] = f.workspaces.list.getSnapshot().items
    expect(b && c).toBeTruthy()
    await expect(f.workspaces.rename(b!.workspaceId, 'Renamed on B')).resolves.toMatchObject({ title: 'Renamed on B' })
    expect(f.forTarget).toHaveBeenCalledWith(target(2))
    expect(f.api.callsOf('workspace.rename')).toEqual([])
    await expect(f.workspaces.insertBefore(b!.workspaceId, c!.workspaceId)).rejects.toThrow('Workspaces cannot move between Runtimes')
  } finally { await f.ctx.fiber.dispose() }
})

it('keeps a foreign draft through base replay and retires it on its own Runtime', async () => {
  const raw = 'same-session' as SessionId
  const projected = `dsh-workspace:${target(2).runtimeId}:${workspace.workspaceId}`
  const reservation = { draftId: 'retained', sessionId: raw, workspacePath: workspace.path }
  const key = 'dsh.workspace.drafts.v1'
  const storage = new Map([[key, JSON.stringify({ [projected]: reservation })]])
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => { storage.set(name, value) },
    removeItem: (name: string) => { storage.delete(name) },
  })
  const f = await fixture()
  try {
    const row = (n: number, blank: boolean) => ({ id: clientSessionKey(target(n), raw),
      runtime: target(n), title: 'Draft', displayTitle: 'Draft', updatedAt: 1, running: false, blank })
    f.sessions.installPersonalDirectory([row(1, false), row(2, true)], true)
    f.workspaces.installPersonalDirectory([group(1), group(2)], target(1).runtimeId)
    expect(JSON.parse(storage.get(key) ?? '{}')).toEqual({ [projected]: reservation })
    f.sessions.installPersonalDirectory([row(2, false)], true)
    expect(JSON.parse(storage.get(key) ?? '{}')).toEqual({})
  } finally { await f.ctx.fiber.dispose() }
})

it('sends prepared Workspace mutations once with their owning Host identifiers', async () => {
  const f = await fixture()
  const prepare = vi.fn(async () => {})
  f.ctx.provide('gatewayEntryRequests', { prepare } as never)
  const anchor = { ...workspace, workspaceId: 'second' as WorkspaceView['workspaceId'] }
  const member = 'member' as SessionId, next = 'next' as SessionId
  const responseWorkspace = { ...workspace, sessionIds: [member, next] }
  f.remoteApi.onWorkspaceRename = async () => ok({ workspace: { ...responseWorkspace, title: 'New title' } })
  f.remoteApi.onWorkspaceInsertBefore = async () => ok({ workspaceIds: [workspace.workspaceId, anchor.workspaceId] })
  f.remoteApi.onWorkspaceInsertSessionBefore = async () => ok({ workspace: responseWorkspace })
  f.remoteApi.onWorkspaceDelete = async () => ok({ deleted: true })
  try {
    f.workspaces.installPersonalDirectory([group(1), { ...group(2), items: [workspace, anchor] }], target(1).runtimeId)
    const [first, second] = f.workspaces.list.getSnapshot().items
    const workspaceId = first!.workspaceId
    await expect(f.workspaces.rename(workspaceId, 'New title')).resolves.toMatchObject({ workspaceId, title: 'New title' })
    await f.workspaces.insertBefore(workspaceId, second!.workspaceId)
    const qualify = (id: SessionId) => clientSessionKey(target(2), id)
    await expect(f.workspaces.insertSessionBefore(workspaceId, qualify(member), qualify(next)))
      .resolves.toMatchObject({ workspaceId, sessionIds: [qualify(member), qualify(next)] })
    await f.workspaces.delete(workspaceId)
    expect(prepare.mock.calls).toEqual(Array.from({ length: 4 }, () => [target(2), undefined]))
    expect(f.remoteApi.callsOf('workspace.rename')).toEqual([{ workspaceId: workspace.workspaceId, title: 'New title' }])
    expect(f.remoteApi.callsOf('workspace.insertBefore')).toEqual([{
      workspaceId: workspace.workspaceId, beforeWorkspaceId: anchor.workspaceId,
    }])
    expect(f.remoteApi.callsOf('workspace.insertSessionBefore')).toEqual([{
      workspaceId: workspace.workspaceId, sessionId: member, beforeSessionId: next,
    }])
    expect(f.remoteApi.callsOf('workspace.delete')).toEqual([{ workspaceId: workspace.workspaceId }])
    await expect(f.workspaces.delete(workspaceId)).rejects.toThrow('withdrawn')
    expect(f.api.callsOf('workspace.delete')).toEqual([])
  } finally { await f.ctx.fiber.dispose() }
})

it.each(['rename', 'delete', 'insertBefore', 'insertSessionBefore'] as const)(
  'prepares the owning Runtime before foreign workspace.%s and cancels a withdrawn target', async (operation) => {
    const f = await fixture()
    const gate = deferred<undefined>()
    const prepare = vi.fn(() => gate.promise)
    f.ctx.provide('gatewayEntryRequests', { prepare } as never)
    try {
      f.workspaces.installPersonalDirectory([group(1), group(2)], target(1).runtimeId)
      const id = f.workspaces.list.getSnapshot().items[0]!.workspaceId
      const pending = operation === 'rename' ? f.workspaces.rename(id, 'Edited')
        : operation === 'delete' ? f.workspaces.delete(id)
          : operation === 'insertBefore' ? f.workspaces.insertBefore(id)
            : f.workspaces.insertSessionBefore(id, clientSessionKey(target(2), 'member' as SessionId))
      const result = pending.then(() => undefined, (reason: unknown) => reason)
      expect(prepare).toHaveBeenCalledWith(target(2), undefined)
      expect(f.forTarget).not.toHaveBeenCalled()
      f.workspaces.installPersonalDirectory([group(1)], target(1).runtimeId)
      gate.resolve(undefined)
      expect(await result).toBeInstanceOf(Error)
      expect(f.remoteApi.callsOf(`workspace.${operation}`)).toEqual([])
      expect(f.api.callsOf(`workspace.${operation}`)).toEqual([])
    } finally { gate.resolve(undefined); await f.ctx.fiber.dispose() }
  },
)

it('loads central directory metadata after account verification without waking a remote Runtime', async () => {
  const f = await fixture(), policy = new ProjectUiPolicyRuntime()
  ctxPolicy(f.ctx, policy)
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ activeRuntime: target(1),
    personalWorkspaces: [group(1), group(2)], items: [] }), { headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fetcher)
  try {
    installPersonalDirectory(f.ctx, f.connection, f.sessions, f.workspaces)
    expect(fetcher).not.toHaveBeenCalled()
    f.hostDescription.set({ version: 'test', cwd: '/work', attachedSessions: 0, home: '/home/test', canOpenPath: true,
      executionAuthorityRequired: true })
    policy.setVerifiedAccountId(7)
    await vi.waitFor(() => { expect(f.workspaces.list.getSnapshot().directoryState).toBe('ready') })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(f.forTarget).not.toHaveBeenCalled()
    expect(f.workspaces.list.getSnapshot().computerGroups).toHaveLength(2)
  } finally { await f.ctx.fiber.dispose() }
})

function ctxPolicy(ctx: Context, policy: ProjectUiPolicyRuntime): void { ctx.provide('projectUiPolicy', policy) }

async function cachedDirectoryFixture() {
  const f = await fixture(), policy = new ProjectUiPolicyRuntime()
  ctxPolicy(f.ctx, policy)
  vi.stubGlobal('location', new URL(`https://harness.invalid/?dshRuntime=${target(1).runtimeId}`))
  const state: { available: boolean; reads: number; nextRead?: (signal: AbortSignal) => Promise<void> } = { available: true, reads: 0 }
  const fetcher = vi.fn(async (path: string, init: RequestInit) => {
    const url = new URL(path, globalThis.location.origin)
    if (url.pathname === '/account/api/runtimes') {
      state.reads++
      const items = [1, 2].map(n => ({ id: target(n).runtimeId, owner: { kind: 'personal', id: 7, name: 'Me' },
        node: { id: target(n).nodeId, name: target(n).nodeName, status: n === 2 && !state.available ? 'offline' : 'active' },
        observedState: 'stopped' }))
      const hold = state.nextRead
      delete state.nextRead
      if (hold !== undefined) await hold(init.signal!)
      return Response.json({ items, nextCursor: null })
    }
    if (url.pathname === '/account/api/workbench/context') return Response.json({
      user: { id: 7, displayName: 'Me' }, projects: [], environment: { id: target(1).runtimeId },
    })
    throw new Error('Unexpected execution or node-content request')
  })
  vi.stubGlobal('fetch', fetcher)
  const requests = new GatewayEntryRequests(f.connection, () => policy.getSnapshot().verifiedAccountId, () => true)
  f.ctx.provide('gatewayEntryRequests', requests)
  f.ctx.effect(() => () => requests.dispose())
  try {
    const directory = installPersonalDirectory(f.ctx, f.connection, f.sessions, f.workspaces)
    f.hostDescription.set({ version: 'test', cwd: '/work', attachedSessions: 0, home: '/home/test', canOpenPath: true,
      executionAuthorityRequired: true, runtimeTarget: target(1) })
    policy.setVerifiedAccountId(7)
    await vi.waitFor(() => { expect(f.workspaces.list.getSnapshot().directoryState).toBe('ready') })
    return { ...f, policy, requests, directory, state, fetcher }
  } catch (error) { await f.ctx.fiber.dispose(); throw error }
}

it('explicitly refreshes cached computer availability without opening a Runtime', async () => {
  const f = await cachedDirectoryFixture()
  const sibling = new GatewayEntryRequests(f.connection, () => 7, () => true)
  try {
    expect(f.directory.getSnapshot()[1]?.status).toBe('active')
    await sibling.catalog()
    const before = f.state.reads
    f.state.available = false
    await f.workspaces.refreshPersonalDirectory()
    expect(f.directory.getSnapshot()[1]?.status).toBe('offline')
    expect(f.state.reads).toBe(before + 1)
    expect(await sibling.catalog()).toMatchObject({ personalWorkspaces: [{ status: 'active' }, { status: 'active' }] })
    expect(f.state.reads).toBe(before + 1)
    f.state.available = true
    await f.workspaces.refreshPersonalDirectory()
    expect(f.directory.getSnapshot()[1]?.status).toBe('active')
    expect(f.state.reads).toBe(before + 2)
    expect(f.forTarget).not.toHaveBeenCalled()
    expect(f.api.callsOf('session.create')).toEqual([])
    expect(f.remoteApi.callsOf('session.create')).toEqual([])
  } finally { await f.ctx.fiber.dispose(); await sibling.dispose() }
})

it('coalesces refreshes received during an older read and waits for the newer availability', async () => {
  const f = await cachedDirectoryFixture(), entered = deferred<undefined>(), release = deferred<undefined>()
  f.state.nextRead = async () => { entered.resolve(undefined); await release.promise }
  try {
    const first = f.workspaces.refreshPersonalDirectory()
    await entered.promise
    f.state.available = false
    const second = f.workspaces.refreshPersonalDirectory(), third = f.workspaces.refreshPersonalDirectory()
    expect(f.state.reads).toBe(2)
    release.resolve(undefined)
    await Promise.all([first, second, third])
    expect(f.state.reads).toBe(3)
    expect(f.directory.getSnapshot()[1]?.status).toBe('offline')
    expect(f.forTarget).not.toHaveBeenCalled()
  } finally { release.resolve(undefined); await f.ctx.fiber.dispose() }
})

it('drains a cancelled refresh and discards its queued follow-up when the document is disposed', async () => {
  const f = await cachedDirectoryFixture(), entered = deferred<AbortSignal>(), release = deferred<undefined>()
  f.state.nextRead = async (signal) => { entered.resolve(signal); await release.promise }
  try {
    const first = f.workspaces.refreshPersonalDirectory(), signal = await entered.promise
    const second = f.workspaces.refreshPersonalDirectory()
    let disposed = false
    const closing = f.ctx.fiber.dispose().then(() => { disposed = true })
    await vi.waitFor(() => { expect(signal.aborted).toBe(true) })
    expect(disposed).toBe(false)
    release.resolve(undefined)
    await Promise.all([first, second, closing])
    expect(f.state.reads).toBe(2)
    expect(f.forTarget).not.toHaveBeenCalled()
  } finally { release.resolve(undefined); await f.ctx.fiber.dispose() }
})

it('rejects an active Runtime mismatch before publishing new directory metadata and clears the cache on account change', async () => {
  const f = await fixture(), policy = new ProjectUiPolicyRuntime()
  ctxPolicy(f.ctx, policy)
  vi.stubGlobal('location', { search: `?dshRuntime=${target(1).runtimeId}` })
  let response = { activeRuntime: target(1), personalWorkspaces: [group(1), group(2)], items: [] }
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(response)))
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const directory = installPersonalDirectory(f.ctx, f.connection, f.sessions, f.workspaces)
    f.hostDescription.set({ version: 'test', cwd: '/work', attachedSessions: 0, home: '/home/test', canOpenPath: true,
      executionAuthorityRequired: true })
    policy.setVerifiedAccountId(7)
    await vi.waitFor(() => { expect(f.workspaces.list.getSnapshot().directoryState).toBe('ready') })
    const before = directory.getSnapshot(), beforeGroups = f.workspaces.list.getSnapshot().computerGroups
    response = { activeRuntime: target(2), personalWorkspaces: [group(3)], items: [] }
    await f.workspaces.refreshPersonalDirectory()
    expect(f.workspaces.list.getSnapshot().directoryState).toBe('error')
    expect(directory.getSnapshot()).toBe(before)
    expect(f.workspaces.list.getSnapshot().computerGroups).toBe(beforeGroups)
    expect(f.forTarget).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledOnce()
    policy.setVerifiedAccountId(undefined)
    expect(directory.getSnapshot()).toBe(before)
    policy.setAccountPermissions('full')
    expect(directory.getSnapshot()).toBe(before)
    policy.setVerifiedAccountId(8)
    expect(directory.getSnapshot()).toEqual([])
  } finally { await f.ctx.fiber.dispose(); report.mockRestore() }
})

it('waits for bootstrap identity verification before restoring only the saved foreign conversation', async () => {
  const storage = new Map<string, string>(), raw = 'restore-on-b' as SessionId
  const saved = clientSessionKey(target(2), raw)
  storage.set(`dsh.personal.current.v1.account:7.runtime:${target(1).runtimeId}`, JSON.stringify({ sessionId: saved }))
  vi.stubGlobal('location', { search: `?dshRuntime=${target(1).runtimeId}` })
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) } })
  const f = await fixture(), policy = new ProjectUiPolicyRuntime()
  ctxPolicy(f.ctx, policy)
  f.sessions.setBaseRuntimeTarget({ kind: 'personal' })
  f.remoteApi.onList = async () => ok({ items: [{ sessionId: raw, updatedAt: 1, running: false, blank: false }] })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.startsWith('/account/api/scope?')
    ? new Response(null, { status: 204, headers: { location: `/?dshRuntime=${target(2).runtimeId}` } })
    : new Response(JSON.stringify({ activeRuntime: target(1),
      personalWorkspaces: Array.from({ length: 20 }, (_, i) => group(i + 1)), items: [{ sessionId: raw, runtime: target(2),
        title: 'Saved on B', updatedAt: 1, blank: false }] }), { headers: { 'content-type': 'application/json' } })))
  try {
    installPersonalDirectory(f.ctx, f.connection, f.sessions, f.workspaces)
    f.hostDescription.set({ version: 'test', cwd: '/work', attachedSessions: 0, home: '/home/test', canOpenPath: true,
      executionAuthorityRequired: true })
    policy.setVerifiedAccountId(7)
    await vi.waitFor(() => { expect(f.workspaces.list.getSnapshot().directoryState).toBe('ready') })
    expect(f.forTarget).not.toHaveBeenCalled()
    f.sessions.setBaseRuntimeTarget(target(1))
    await vi.waitFor(() => { expect(f.sessions.list.getSnapshot().current).toBe(saved) })
    expect(f.forTarget).toHaveBeenCalledWith(target(2))
    expect(f.forTarget.mock.calls.every(([selected]) => selected.runtimeId === target(2).runtimeId)).toBe(true)
  } finally { await f.ctx.fiber.dispose() }
})

it.each(['recover', 'clear', 'relocated', 'unqualified'] as const)('keeps the offline selection until an authorized restore or explicit clear (%s)', async (action) => {
  const raw = 'offline-on-b' as SessionId, saved = clientSessionKey(action === 'unqualified' ? { kind: 'personal' } : target(2), raw)
  const key = `dsh.personal.current.v1.account:7.runtime:${target(1).runtimeId}`
  const pointer = { sessionId: saved, ...(action === 'relocated' ? { nodeId: target(3).nodeId } : {}) }
  const storage = new Map([[key, JSON.stringify(pointer)]])
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v) } })
  vi.stubGlobal('location', { search: `?dshRuntime=${target(1).runtimeId}` })
  const f = await fixture(), policy = new ProjectUiPolicyRuntime()
  ctxPolicy(f.ctx, policy)
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.startsWith('/account/api/scope?')
    ? new Response(null, { status: 204, headers: { location: `/?dshRuntime=${target(2).runtimeId}` } })
    : Response.json({ activeRuntime: target(1), personalWorkspaces: [group(1), group(2)], paged: true, items: [] })))
  f.remoteApi.onList = async () => ok({ items: [{ sessionId: raw, updatedAt: 1, running: false, blank: false }] })
  const check = vi.spyOn(f.sessions, 'ensureSession').mockRejectedValueOnce(new Error('Computer is offline'))
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    installPersonalDirectory(f.ctx, f.connection, f.sessions, f.workspaces)
    f.hostDescription.set({ version: 'test', cwd: '/work', attachedSessions: 0,
      home: '/home/test', canOpenPath: true, executionAuthorityRequired: true })
    policy.setVerifiedAccountId(7)
    if (action === 'relocated' || action === 'unqualified') {
      await vi.waitFor(() => { expect(f.workspaces.list.getSnapshot().directoryState).toBe('ready') })
      await f.workspaces.refreshPersonalDirectory()
      expect(check).not.toHaveBeenCalled()
      expect(f.forTarget).not.toHaveBeenCalled()
      expect(JSON.parse(storage.get(key)!)).toEqual(pointer)
      return
    }
    await vi.waitFor(() => { expect(check).toHaveBeenCalledTimes(1) })
    f.sessions.list.set({ ...f.sessions.list.getSnapshot(), phase: 'ready', current: undefined })
    expect(JSON.parse(storage.get(key)!)).toEqual({ sessionId: saved })
    if (action === 'clear') f.sessions.clear()
    await f.workspaces.refreshPersonalDirectory()
    if (action === 'recover') {
      await vi.waitFor(() => { expect(f.sessions.list.getSnapshot().current).toBe(saved) })
      expect(check.mock.calls.map(([runtime]) => runtime.runtimeId)).toEqual([target(2).runtimeId, target(2).runtimeId])
    } else {
      expect(JSON.parse(storage.get(key)!)).toEqual({})
      expect(check).toHaveBeenCalledTimes(1)
    }
  } finally { log.mockRestore(); await f.ctx.fiber.dispose() }
})

it('queues a restore retry that arrives while the previous open is still in flight', async () => {
  const raw = 'retry-on-b' as SessionId, saved = clientSessionKey(target(2), raw)
  const key = `dsh.personal.current.v1.account:7.runtime:${target(1).runtimeId}`
  const storage = new Map([[key, JSON.stringify({ sessionId: saved })]])
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v) } })
  vi.stubGlobal('location', { search: `?dshRuntime=${target(1).runtimeId}` })
  const f = await fixture(), policy = new ProjectUiPolicyRuntime()
  ctxPolicy(f.ctx, policy)
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.startsWith('/account/api/scope?')
    ? new Response(null, { status: 204, headers: { location: `/?dshRuntime=${target(2).runtimeId}` } })
    : Response.json({ activeRuntime: target(1), personalWorkspaces: [group(1), group(2)], paged: true,
      items: [{ sessionId: raw, runtime: target(2), title: 'Saved on B', updatedAt: 1, blank: false }] })))
  f.remoteApi.onList = async () => ok({ items: [{ sessionId: raw, updatedAt: 1, running: false, blank: false }] })
  const gate = deferred<boolean>()
  const check = vi.spyOn(f.sessions, 'ensureSession').mockImplementationOnce(async () => gate.promise)
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    installPersonalDirectory(f.ctx, f.connection, f.sessions, f.workspaces)
    f.hostDescription.set({ version: 'test', cwd: '/work', attachedSessions: 0,
      home: '/home/test', canOpenPath: true, executionAuthorityRequired: true })
    policy.setVerifiedAccountId(7)
    await vi.waitFor(() => { expect(check).toHaveBeenCalledTimes(1) })
    await f.workspaces.refreshPersonalDirectory()
    gate.resolve(false)
    await vi.waitFor(() => { expect(check).toHaveBeenCalledTimes(2) })
    await vi.waitFor(() => { expect(f.sessions.list.getSnapshot().current).toBe(saved) })
  } finally { gate.resolve(false); log.mockRestore(); await f.ctx.fiber.dispose() }
})

it('retries the pending restore when a superseding refresh drops the retried flight', async () => {
  const raw = 'revive-on-b' as SessionId, saved = clientSessionKey(target(2), raw)
  const key = `dsh.personal.current.v1.account:7.runtime:${target(1).runtimeId}`
  const storage = new Map([[key, JSON.stringify({ sessionId: saved })]])
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v) } })
  vi.stubGlobal('location', { search: `?dshRuntime=${target(1).runtimeId}` })
  const f = await fixture(), policy = new ProjectUiPolicyRuntime()
  ctxPolicy(f.ctx, policy)
  const catalog = { activeRuntime: target(1), personalWorkspaces: [group(1), group(2)], paged: true,
    items: [{ sessionId: raw, runtime: target(2), title: 'Saved on B', updatedAt: 1, blank: false }] }
  const holds: PromiseWithResolvers<Response>[] = []
  let catalogReads = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/account/api/scope?')) {
      return new Response(null, { status: 204, headers: { location: `/?dshRuntime=${target(2).runtimeId}` } })
    }
    catalogReads += 1
    if (catalogReads === 1) return Response.json(catalog)
    const hold = Promise.withResolvers<Response>()
    holds.push(hold)
    return hold.promise
  }))
  f.remoteApi.onList = async () => ok({ items: [{ sessionId: raw, updatedAt: 1, running: false, blank: false }] })
  const check = vi.spyOn(f.sessions, 'ensureSession').mockRejectedValueOnce(new Error('Computer is offline'))
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    installPersonalDirectory(f.ctx, f.connection, f.sessions, f.workspaces)
    f.hostDescription.set({ version: 'test', cwd: '/work', attachedSessions: 0, home: '/home/test',
      canOpenPath: true, executionAuthorityRequired: true })
    policy.setVerifiedAccountId(7)
    await vi.waitFor(() => { expect(check).toHaveBeenCalledTimes(1) })
    const retryFlight = f.workspaces.refreshPersonalDirectory()
    await vi.waitFor(() => { expect(catalogReads).toBe(2) })
    // A deployment republish aborts the in-flight retry refresh and restarts a
    // plain one — the pending retry must land on the refresh that replaces it.
    f.deployment.set({ phase: 'ready', showComputer: true, aggregateComputers: true })
    await vi.waitFor(() => { expect(catalogReads).toBe(3) })
    for (const hold of holds) hold.resolve(Response.json(catalog))
    await retryFlight
    await vi.waitFor(() => { expect(check).toHaveBeenCalledTimes(2) })
    await vi.waitFor(() => { expect(f.sessions.list.getSnapshot().current).toBe(saved) })
    expect(check.mock.calls.map(([runtime]) => runtime.runtimeId)).toEqual([target(2).runtimeId, target(2).runtimeId])
  } finally { for (const hold of holds) hold.resolve(Response.json(catalog)); log.mockRestore(); await f.ctx.fiber.dispose() }
})

it('lets a new navigation supersede the saved target while the initial directory is loading', async () => {
  const saved = clientSessionKey(target(2), 'previous' as SessionId)
  const key = `dsh.personal.current.v1.account:7.runtime:${target(1).runtimeId}`
  const storage = new Map([[key, JSON.stringify({ sessionId: saved })]])
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v) } })
  vi.stubGlobal('location', { search: `?dshRuntime=${target(1).runtimeId}` })
  const f = await fixture(), policy = new ProjectUiPolicyRuntime()
  ctxPolicy(f.ctx, policy)
  const response = Promise.withResolvers<Response>()
  const request = vi.fn(() => response.promise)
  vi.stubGlobal('fetch', request)
  const check = vi.spyOn(f.sessions, 'ensureSession')
  try {
    installPersonalDirectory(f.ctx, f.connection, f.sessions, f.workspaces)
    f.hostDescription.set({ version: 'test', cwd: '/work', attachedSessions: 0, home: '/home/test',
      canOpenPath: true, executionAuthorityRequired: true })
    policy.setVerifiedAccountId(7)
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(1) })
    const navigation = f.sessions.beginNavigation()
    response.resolve(Response.json({ activeRuntime: target(1), personalWorkspaces: [group(1), group(2)], paged: true, items: [] }))
    await vi.waitFor(() => { expect(f.workspaces.list.getSnapshot().directoryState).toBe('ready') })
    expect(navigation.aborted).toBe(false)
    expect(check).not.toHaveBeenCalled()
    expect(JSON.parse(storage.get(key)!)).toEqual({ sessionId: saved })
  } finally { await f.ctx.fiber.dispose() }
})

it('adopts the migrated computer on the bootstrap target while stale requests stay rejected', async () => {
  const f = await fixture()
  const moved = { ...target(1), nodeId: target(2).nodeId, nodeName: target(2).nodeName }
  try {
    f.sessions.setBaseRuntimeTarget(moved)
    expect(f.sessions.bootstrapRuntimeTarget()).toEqual(moved)
    expect(f.forTarget).not.toHaveBeenCalled()
  } finally { await f.ctx.fiber.dispose() }
})

it('does not overwrite a completed user selection when the saved restore lands late', async () => {
  const storage = new Map<string, string>()
  const rawSaved = 'saved-on-b' as SessionId, rawLocal = 'picked-local' as SessionId
  const saved = clientSessionKey(target(2), rawSaved)
  const picked = clientSessionKey(target(1), rawLocal)
  storage.set(`dsh.personal.current.v1.account:7.runtime:${target(1).runtimeId}`, JSON.stringify({ sessionId: saved }))
  vi.stubGlobal('location', { search: `?dshRuntime=${target(1).runtimeId}` })
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) } })
  const f = await fixture(), policy = new ProjectUiPolicyRuntime()
  ctxPolicy(f.ctx, policy)
  f.api.onList = async () => ok({ items: [{ sessionId: rawLocal, updatedAt: 1, running: false, blank: false }] })
  f.remoteApi.onList = async () => ok({ items: [{ sessionId: rawSaved, updatedAt: 1, running: false, blank: false }] })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.startsWith('/account/api/scope?')
    ? new Response(null, { status: 204, headers: { location: `/?dshRuntime=${target(2).runtimeId}` } })
    : new Response(JSON.stringify({ activeRuntime: target(1),
      personalWorkspaces: [group(1), group(2)], items: [{ sessionId: rawSaved, runtime: target(2),
        title: 'Saved on B', updatedAt: 1, blank: false }] }), { headers: { 'content-type': 'application/json' } })))
  try {
    await f.base.refresh()
    // The user selection commits before the ambient restore begins.
    f.sessions.open(rawLocal)
    expect(f.sessions.list.getSnapshot().current).toBe(picked)
    installPersonalDirectory(f.ctx, f.connection, f.sessions, f.workspaces)
    f.hostDescription.set({ version: 'test', cwd: '/work', attachedSessions: 0, home: '/home/test', canOpenPath: true,
      executionAuthorityRequired: true })
    policy.setVerifiedAccountId(7)
    // The restore sees the committed selection and yields before opening B's
    // runtime at all: the committed user's Session keeps the current slot.
    await vi.waitFor(() => { expect(f.workspaces.list.getSnapshot().directoryState).toBe('ready') })
    expect(f.remoteApi.callsOf('session.history')).toHaveLength(0)
    expect(f.sessions.list.getSnapshot().current).toBe(picked)
  } finally { await f.ctx.fiber.dispose() }
})

it('still restores the saved Session over an ambient selection the user never committed', async () => {
  const storage = new Map<string, string>()
  const rawSaved = 'saved-on-b' as SessionId, rawLocal = 'ambient-local' as SessionId
  const saved = clientSessionKey(target(2), rawSaved)
  storage.set(`dsh.personal.current.v1.account:7.runtime:${target(1).runtimeId}`, JSON.stringify({ sessionId: saved }))
  vi.stubGlobal('location', { search: `?dshRuntime=${target(1).runtimeId}` })
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) } })
  const f = await fixture(), policy = new ProjectUiPolicyRuntime()
  ctxPolicy(f.ctx, policy)
  const intents = new ConversationIntents()
  f.ctx.provide('conversationIntents', intents)
  f.ctx.on('conversation/prepare-input', async () => true)
  f.api.onList = async () => ok({ items: [{ sessionId: rawLocal, updatedAt: 1, running: false, blank: false }] })
  f.remoteApi.onList = async () => ok({ items: [{ sessionId: rawSaved, updatedAt: 1, running: false, blank: false }] })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.startsWith('/account/api/scope?')
    ? new Response(null, { status: 204, headers: { location: `/?dshRuntime=${target(2).runtimeId}` } })
    : new Response(JSON.stringify({ activeRuntime: target(1),
      personalWorkspaces: [group(1), group(2)], items: [{ sessionId: rawSaved, runtime: target(2),
        title: 'Saved on B', updatedAt: 1, blank: false }] }), { headers: { 'content-type': 'application/json' } })))
  try {
    await f.base.refresh()
    // An ambient selection (startup restore, retained pane) never activated
    // its Agent, so the account's last personal selection still supersedes it.
    f.sessions.open(rawLocal, { activate: false })
    installPersonalDirectory(f.ctx, f.connection, f.sessions, f.workspaces)
    f.hostDescription.set({ version: 'test', cwd: '/work', attachedSessions: 0, home: '/home/test', canOpenPath: true,
      executionAuthorityRequired: true })
    policy.setVerifiedAccountId(7)
    await vi.waitFor(() => { expect(f.sessions.list.getSnapshot().current).toBe(saved) })
    expect(intents.snapshot.getSnapshot()).toEqual({ saved: [] })
  } finally { await f.ctx.fiber.dispose() }
})

async function pendingPersonalRestore() {
  const rawSaved = 'saved-on-b' as SessionId, rawLocal = 'pane-on-a' as SessionId
  const saved = clientSessionKey(target(2), rawSaved), local = clientSessionKey(target(1), rawLocal)
  const key = `dsh.personal.current.v1.account:7.runtime:${target(1).runtimeId}`
  const storage = new Map([[key, JSON.stringify({ sessionId: saved, nodeId: target(2).nodeId })]])
  vi.stubGlobal('location', { search: `?dshRuntime=${target(1).runtimeId}` })
  vi.stubGlobal('sessionStorage', { getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => { storage.set(name, value) } })
  const f = await fixture(), policy = new ProjectUiPolicyRuntime(), intents = new ConversationIntents()
  ctxPolicy(f.ctx, policy)
  f.ctx.provide('conversationIntents', intents)
  const drafts = new Map<SessionId, string>([[local, 'existing local draft'], [saved, 'existing remote draft']])
  f.ctx.on('conversation/prepare-input', async id => drafts.has(id))
  const append = vi.fn(({ sessionId, text }: { sessionId: SessionId; text: string }) => {
    drafts.set(sessionId, drafts.get(sessionId)! + text)
    return true as const
  })
  f.ctx.on('conversation/append-input', append)
  f.api.onList = async () => ok({ items: [{ sessionId: rawLocal, updatedAt: 1, running: true, blank: false }] })
  f.remoteApi.onList = async () => ok({ items: [{ sessionId: rawSaved, updatedAt: 1, running: true, blank: false }] })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.startsWith('/account/api/scope?')
    ? new Response(null, { status: 204, headers: { location: `/?dshRuntime=${target(2).runtimeId}` } })
    : Response.json({ activeRuntime: target(1), personalWorkspaces: [group(1), group(2)], paged: true,
      items: [{ sessionId: rawSaved, runtime: target(2), title: 'Saved on B', updatedAt: 1, blank: false }] })))
  const entered = deferred<undefined>(), release = deferred<undefined>(), settled = deferred<undefined>()
  const original = f.sessions.ensureSession.bind(f.sessions)
  const check = vi.spyOn(f.sessions, 'ensureSession').mockImplementationOnce(async (...args) => {
    entered.resolve(undefined)
    await release.promise
    try { return await original(...args) } finally { settled.resolve(undefined) }
  })
  try {
    await f.base.refresh()
    installPersonalDirectory(f.ctx, f.connection, f.sessions, f.workspaces)
    f.hostDescription.set({ version: 'test', cwd: '/work', attachedSessions: 0, home: '/home/test',
      canOpenPath: true, executionAuthorityRequired: true })
    policy.setVerifiedAccountId(7)
    await entered.promise
    return { ...f, intents, drafts, append, saved, local, key, storage, release, settled, check }
  } catch (error) { release.resolve(undefined); await f.ctx.fiber.dispose(); throw error }
}

it.each([
  ['workbench-first', ''], ['workbench-first', ' unsent on B'],
  ['personal-first', ''], ['personal-first', ' unsent on B'],
] as const)('settles only the owned restore editor when %s with text %j', async (order, text) => {
  const f = await pendingPersonalRestore()
  try {
    const intent = f.intents.snapshot.getSnapshot().active!
    expect(intent.target).toEqual(target(2))
    f.intents.edit(intent.id, text)
    if (order === 'workbench-first') {
      f.sessions.open(f.local, { activate: false })
      expect(f.intents.snapshot.getSnapshot().active).toBeUndefined()
      expect(f.intents.snapshot.getSnapshot().saved).toEqual(text === '' ? [] : [expect.objectContaining({
        id: intent.id, target: target(2), text, phase: 'unavailable' })])
      f.release.resolve(undefined)
      await f.settled.promise
      await f.workspaces.refreshPersonalDirectory()
      expect(f.check).toHaveBeenCalledTimes(1)
      expect(f.sessions.list.getSnapshot().current).toBe(f.local)
      expect(f.append).not.toHaveBeenCalled()
      expect(JSON.parse(f.storage.get(f.key)!)).toEqual({ sessionId: f.saved, nodeId: target(2).nodeId })
      if (text !== '') {
        f.intents.resume(intent.id)
        await vi.waitFor(() => { expect(f.sessions.list.getSnapshot().current).toBe(f.saved) })
        expect(f.check.mock.calls[1]?.[0]).toEqual(target(2))
      }
    } else {
      f.release.resolve(undefined)
      await vi.waitFor(() => { expect(f.sessions.list.getSnapshot().current).toBe(f.saved) })
      f.sessions.open(f.local, { activate: false })
    }
    expect(f.intents.snapshot.getSnapshot()).toEqual({ saved: [] })
    expect(f.drafts.get(f.local)).toBe('existing local draft')
    expect(f.drafts.get(f.saved)).toBe('existing remote draft' + text)
    expect(f.append).toHaveBeenCalledTimes(text === '' ? 0 : 1)
    expect(f.api.callsOf('session.prompt')).toEqual([])
    expect(f.remoteApi.callsOf('session.prompt')).toEqual([])
    expect(f.api.callsOf('session.cancel')).toEqual([])
    expect(f.remoteApi.callsOf('session.cancel')).toEqual([])
  } finally { f.release.resolve(undefined); await f.ctx.fiber.dispose(); f.intents.clear() }
})

it('does not withdraw another preparation when a superseded personal restore settles late', async () => {
  const f = await pendingPersonalRestore(), nextReady = deferred<undefined>()
  try {
    const original = f.intents.snapshot.getSnapshot().active!
    f.intents.edit(original.id, 'retained on B')
    const next = f.intents.begin({ target: target(3), label: 'Computer 3' }, () => nextReady.promise)
    f.intents.edit(next, 'new on C')
    f.sessions.open(f.local, { activate: false })
    expect(f.intents.snapshot.getSnapshot().active).toMatchObject({ id: next, text: 'new on C', phase: 'preparing' })
    f.release.resolve(undefined)
    await f.settled.promise
    await f.workspaces.refreshPersonalDirectory()
    expect(f.intents.snapshot.getSnapshot()).toMatchObject({ active: { id: next, target: target(3), text: 'new on C', phase: 'preparing' },
      saved: [{ id: original.id, target: target(2), text: 'retained on B' }] })
    expect(f.append).not.toHaveBeenCalled()
  } finally { f.release.resolve(undefined); nextReady.resolve(undefined); await f.ctx.fiber.dispose(); f.intents.clear() }
})

it('retains a deliberately resumed original-target draft while the cancelled read still settles', async () => {
  const f = await pendingPersonalRestore()
  try {
    const intent = f.intents.snapshot.getSnapshot().active!
    f.intents.edit(intent.id, ' delayed draft')
    f.sessions.open(f.local, { activate: false })
    f.intents.resume(intent.id)
    await vi.waitFor(() => { expect(f.sessions.list.getSnapshot().current).toBe(f.saved) })
    expect(f.drafts.get(f.saved)).toBe('existing remote draft delayed draft')
    f.release.resolve(undefined)
    await f.settled.promise
    await f.workspaces.refreshPersonalDirectory()
    expect(f.check).toHaveBeenCalledTimes(2)
    expect(f.intents.snapshot.getSnapshot()).toEqual({ saved: [] })
    expect(f.append).toHaveBeenCalledOnce()
    expect(f.sessions.list.getSnapshot().current).toBe(f.saved)
  } finally { f.release.resolve(undefined); await f.ctx.fiber.dispose(); f.intents.clear() }
})

it('keeps captured directory operations on B after selection returns to the bootstrap computer', async () => {
  const f = await fixture()
  try {
    await f.workspaces.listDirectory(undefined, undefined, target(2))
    await f.workspaces.create({ path: '/work/new-on-b', runtimeTarget: target(2) })
    await f.workspaces.createDirectory('/work', 'new-on-b', target(2))
    expect(f.remoteApi.callsOf('host.listDirectory')).toEqual([{}])
    expect(f.remoteApi.callsOf('workspace.create')).toEqual([{ path: '/work/new-on-b' }])
    expect(f.api.callsOf('host.listDirectory')).toEqual([])
    await f.workspaces.create({ path: '/work/new-on-a', runtimeTarget: null })
    expect(f.api.callsOf('workspace.create')).toEqual([{ path: '/work/new-on-a' }])
  } finally { await f.ctx.fiber.dispose() }
})
