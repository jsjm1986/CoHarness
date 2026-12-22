import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, AgentFactory } from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionDraftId } from '@deepseek-ai/dsh-session/types'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { DirectoryPickerError } from '@deepseek-ai/dsh-host-directory-picker'
import type { DirectoryPickerCapability } from '@deepseek-ai/dsh-host-directory-picker'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import type { HostFrame, WorkspaceId } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { RpcRequest, RpcResponse } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy, toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { sessionBackedInbox, unsupportedInbox } from '../../../core/agent-loop/tests/inbox-helpers.ts'

let nextRpc = 1

function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`workspace-${String(nextRpc++)}`), payload }
}

function expectOk<T>(response: RpcResponse<T>): T {
  expect(response.result.ok).toBe(true)
  if (!response.result.ok) throw new Error('unreachable')
  return response.result.value
}

async function nextHostFrame(
  stream: AsyncIterator<RpcRequest<HostFrame>>,
): Promise<RpcRequest<HostFrame>> {
  const next = await stream.next()
  if (next.done === true) throw new Error('Host stream ended before the expected increment')
  return next.value
}

function stubAgent(session: Session): Agent {
  const agent: Agent = {
    id: session.id,
    options: {},
    session,
    inbox: unsupportedInbox(),
    status: 'idle',
    ctx: new Context(),
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel() {},
    runMaintenance: job => job(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  sessionBackedInbox(agent)
  return agent
}

/** Compose the API over real Session, Agent, Storage, Domain, and Workspace services. */
async function harness(
  suppliedRoot?: string,
  picker: DirectoryPickerCapability = { kind: 'native', pick: async () => null },
  extras: {
    openPath?: (path: string, signal: AbortSignal) => Promise<void>
    canOpenPath?: () => boolean
  } = {},
) {
  const root = suppliedRoot ?? realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-apiproxy-workspace-')))
  const ctx = new Context()
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() }
    finally { if (suppliedRoot === undefined) rmSync(root, { recursive: true, force: true }) }
  })
  await ctx.plugin(LocalFileSystem, { cwd: process.cwd() })
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', storageDomain)
  ctx.provide('storageDomain', storageDomain)
  ctx.provide('sessionPersistence', { list: () => Promise.resolve([]),
    listHeaders: () => Promise.resolve([]),
  } as never)
  await ctx.plugin(WorkspaceRegistry)

  const factory: AgentFactory = {
    async createAgent(_ownerCtx, options) {
      const session = ctx.sessions.create(
        options.sessionId,
        options.meta === undefined ? {} : { meta: options.meta },
      )
      const agent = stubAgent(session)
      const unregister = ctx.agents.register(agent)
      await unregister
      return {
        agent,
        dispose: unregister,
        tryDisposeIdle: async () => false,
      }
    },
    async resume() {
      throw new Error('test harness has no persisted sessions')
    },
  }
  ctx.agents.setFactory(factory)
  // Structural picker fake: the gateway only reads capability(); a stable
  // object per harness mirrors the seam's stability contract.
  ctx.provide('directoryPicker', { capability: () => picker } as never)
  const api = createApiProxy(ctx, {
    defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }),
    cwd: root,
    ...extras.openPath === undefined ? {} : { openPath: extras.openPath },
    ...extras.canOpenPath === undefined ? {} : { canOpenPath: extras.canOpenPath },
  })
  return { api, ctx, storageDomain, root }
}

/** Stage one directory under the harness root for path adoption. */
function stageDir(root: string, name: string): string {
  const path = join(root, name)
  mkdirSync(path)
  return path
}

describe('host.pickDirectory', () => {
  it('returns a selected path or explicit cancellation from the native capability', async () => {
    const selected = await harness(undefined, { kind: 'native', pick: async () => '/tmp/project' })
    expect((await selected.api.host.pickDirectory(request({}), new AbortController().signal)).result)
      .toEqual({ ok: true, value: { path: '/tmp/project' } })

    const cancelled = await harness(undefined, { kind: 'native', pick: async () => null })
    expect((await cancelled.api.host.pickDirectory(request({}), new AbortController().signal)).result)
      .toEqual({ ok: true, value: { path: null } })
  })

  it('propagates abort into the native capability as a cancelled RPC error', async () => {
    const { api } = await harness(undefined, {
      kind: 'native',
      pick: signal => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      }),
    })
    const abort = new AbortController()
    const pending = api.host.pickDirectory(request({}), abort.signal)
    abort.abort()
    expect((await pending).result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  })

  it('folds a non-abort native-chooser failure into an internal error', async () => {
    const { api } = await harness(undefined, { kind: 'native', pick: async () => { throw new Error('no chooser installed') } })
    const response = await api.host.pickDirectory(request({}), new AbortController().signal)
    expect(response.result).toMatchObject({ ok: false, error: { code: 'internal' } })
  })

  it('refuses the native RPC under a browse composition', async () => {
    const { api } = await harness(undefined, BROWSE_STUB)
    const response = await api.host.pickDirectory(request({}), new AbortController().signal)
    expect(response.result).toMatchObject({
      ok: false,
      error: { code: 'directory-picker-unavailable', details: { capability: 'browse' } },
    })
  })
})

/** Canned browse capability: one listing, one created path, typed failures on demand. */
const BROWSE_STUB: DirectoryPickerCapability = {
  kind: 'browse',
  list: async (path) => {
    if (path === '/denied') throw new DirectoryPickerError('directory-unreadable', '/denied', 'cannot list /denied')
    const target = path ?? '/home/user'
    return {
      path: target,
      home: '/home/user',
      crumbs: [{ name: '/', path: '/', hidden: false }],
      entries: [{ name: 'projects', path: `${target}/projects`, hidden: false }],
      truncated: false,
    }
  },
  createDirectory: async (path, name) => {
    if (name === 'taken') throw new DirectoryPickerError('directory-exists', `${path}/${name}`, 'already exists')
    if (name === 'unwritable') throw new Error('disk detached')
    return `${path}/${name}`
  },
}

describe('host.listDirectory / host.createDirectory', () => {
  it('serves listings and creation through the browse capability, defaulting to home', async () => {
    const { api } = await harness(undefined, BROWSE_STUB)
    const home = await api.host.listDirectory(request({}), new AbortController().signal)
    expect(home.result).toMatchObject({ ok: true, value: { path: '/home/user', home: '/home/user' } })
    const listed = await api.host.listDirectory(request({ path: '/home/user/projects' }), new AbortController().signal)
    expect(listed.result).toMatchObject({ ok: true, value: { path: '/home/user/projects' } })
    const created = await api.host.createDirectory(request({ path: '/home/user', name: 'fresh' }))
    expect(created.result).toEqual({ ok: true, value: { path: '/home/user/fresh' } })
  })

  it('maps typed picker failures onto the wire error codes and folds unknown throws to internal', async () => {
    const { api } = await harness(undefined, BROWSE_STUB)
    expect((await api.host.listDirectory(request({ path: '/denied' }), new AbortController().signal)).result).toMatchObject({
      ok: false, error: { code: 'directory-unreadable', details: { path: '/denied' } },
    })
    expect((await api.host.createDirectory(request({ path: '/home/user', name: 'taken' }))).result).toMatchObject({
      ok: false, error: { code: 'directory-exists' },
    })
    expect((await api.host.createDirectory(request({ path: '/home/user', name: 'unwritable' }))).result).toMatchObject({
      ok: false, error: { code: 'internal' },
    })
  })

  it('reports an aborted listing as cancelled, like the other signal-following RPCs', async () => {
    const { api } = await harness(undefined, {
      kind: 'browse',
      list: (_path, signal) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => { reject(new Error('scan aborted')) }, { once: true })
      }),
      createDirectory: async () => '/never',
    })
    const abort = new AbortController()
    const pending = api.host.listDirectory(request({}), abort.signal)
    abort.abort()
    expect((await pending).result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  })

  it('refuses the browse RPCs under a native composition', async () => {
    const { api } = await harness()
    expect((await api.host.listDirectory(request({}), new AbortController().signal)).result).toMatchObject({
      ok: false, error: { code: 'directory-picker-unavailable', details: { capability: 'native' } },
    })
    expect((await api.host.createDirectory(request({ path: '/x', name: 'y' }))).result).toMatchObject({
      ok: false, error: { code: 'directory-picker-unavailable', details: { capability: 'native' } },
    })
  })
})

describe('host.openPath', () => {
  it('describes whether this deployment can reach a user-visible native desktop', async () => {
    const visible = await harness(undefined, undefined, { canOpenPath: () => true })
    const headless = await harness(undefined, undefined, { canOpenPath: () => false })
    expect(expectOk(await visible.api.host.describe(request({}))).canOpenPath).toBe(true)
    expect(expectOk(await headless.api.host.describe(request({}))).canOpenPath).toBe(false)
    expect(expectOk(await visible.api.host.describe(request({}))).home).toBe(homedir())
  })

  it('opens through the injected native boundary', async ({ onTestFinished }) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-apiproxy-workspace-')))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const opened: string[] = []
    const { api, ctx } = await harness(root, undefined, {
      openPath: async (path) => { opened.push(path) },
    })
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      for (const copy of opened) expect(existsSync(copy)).toBe(false)
    })
    // The filesystem round-trip accepts only the canonical Host path a
    // resolved target reports back, so the fixture names its realpathed root.
    const target = join(root, 'a.txt')
    writeFileSync(target, 'document')
    expect((await api.host.openPath(request({ path: target }), new AbortController().signal)).result)
      .toEqual({ ok: true, value: { opened: true } })
    expect(opened).toHaveLength(1)
    expect(opened[0]).not.toBe(target)
    const [copy] = opened
    if (copy === undefined) throw new Error('desktop opener did not receive a copy')
    expect(readFileSync(copy, 'utf8')).toBe('document')
  })

  it('propagates abort into the native boundary as a cancelled RPC error', async () => {
    const entered = Promise.withResolvers<AbortSignal>()
    const { api, root } = await harness(undefined, undefined, {
      openPath: (_path, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
        entered.resolve(signal)
      }),
    })
    const target = join(root, 'a.txt')
    writeFileSync(target, 'document')
    const abort = new AbortController()
    const pending = api.host.openPath(request({ path: target }), abort.signal)
    const openerSignal = await Promise.race([entered.promise, pending])
    expect(openerSignal).toBeInstanceOf(AbortSignal)
    abort.abort()
    expect(openerSignal).toMatchObject({ aborted: true })
    expect((await pending).result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  })
})

describe('workspace.create', () => {
  it('serializes concurrent creates of one path into a single registration', async () => {
    const { api, root } = await harness()
    const target = stageDir(root, 'alpha')
    const responses = await Promise.all([
      api.workspace.create(request({ path: target })),
      api.workspace.create(request({ path: target })),
    ])
    const values = responses.map(response => expectOk(response))
    const created = values.find(value => value.created)
    const resolved = values.find(value => !value.created)

    expect(created).toMatchObject({ workspace: { path: target, title: 'alpha' } })
    expect(resolved?.workspace.workspaceId).toBe(created?.workspace.workspaceId)
    expect(expectOk(await api.workspace.list(request({}))).items).toHaveLength(1)
  })

  it('adopts only existing directories', async () => {
    const { api, root } = await harness()
    const existing = stageDir(root, 'existing')
    const first = expectOk(await api.workspace.create(request({ path: existing })))
    const repeated = expectOk(await api.workspace.create(request({ path: existing })))
    expect(first).toMatchObject({ created: true, workspace: { path: existing, title: 'existing' } })
    expect(repeated).toMatchObject({ created: false, workspace: { workspaceId: first.workspace.workspaceId } })

    expectOk(await api.workspace.rename(request({
      workspaceId: first.workspace.workspaceId,
      title: 'renamed-existing',
    })))
    const reopened = expectOk(await api.workspace.create(request({ path: existing })))
    expect(reopened.workspace.title).toBe('renamed-existing')

    const missing = join(root, 'missing')
    const missingResult = await api.workspace.create(request({ path: missing }))
    expect(missingResult.result).toMatchObject({ ok: false, error: { code: 'workspace-invalid-path' } })
    expect(existsSync(missing)).toBe(false)
  })

  it('adopts different paths that derive the same Workspace title', async () => {
    const { api, root } = await harness()
    const first = join(root, 'one', 'project')
    const second = join(root, 'two', 'project')
    mkdirSync(first, { recursive: true })
    mkdirSync(second, { recursive: true })
    const firstResult = expectOk(await api.workspace.create(request({ path: first })))
    const secondResult = expectOk(await api.workspace.create(request({ path: second })))
    expect(firstResult).toMatchObject({
      created: true,
      workspace: { path: first, title: 'project' },
    })
    expect(secondResult).toMatchObject({
      created: true,
      workspace: { path: second, title: 'project' },
    })
    expect(secondResult.workspace.workspaceId).not.toBe(firstResult.workspace.workspaceId)
    expect(expectOk(await api.workspace.list(request({}))).items.map(workspace => workspace.path))
      .toEqual([second, first])
  })
})

describe('workspace.insertBefore', () => {
  it('commits the complete order, streams one order frame, and maps unknown ids', async () => {
    const { api, ctx, root } = await harness()
    const first = expectOk(await api.workspace.create(request({ path: stageDir(root, 'first') }))).workspace
    const second = expectOk(await api.workspace.create(request({ path: stageDir(root, 'second') }))).workspace
    const third = expectOk(await api.workspace.create(request({ path: stageDir(root, 'third') }))).workspace

    const abort = new AbortController()
    const listWorkspaces = vi.spyOn(ctx.workspaceRegistry, 'list')
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    expect(listWorkspaces).toHaveBeenCalledTimes(1)
    const changed = nextHostFrame(stream)
    const reordered = expectOk(await api.workspace.insertBefore(request({
      workspaceId: first.workspaceId,
      beforeWorkspaceId: second.workspaceId,
    })))
    expect(reordered.workspaceIds).toEqual([third.workspaceId, first.workspaceId, second.workspaceId])
    expect(await changed).toMatchObject({
      payload: {
        type: 'host/workspace-order-changed',
        workspaceIds: [third.workspaceId, first.workspaceId, second.workspaceId],
      },
    })
    expect(expectOk(await api.workspace.list(request({}))).items.map(item => item.workspaceId))
      .toEqual(reordered.workspaceIds)

    const missingSource = await api.workspace.insertBefore(request({
      workspaceId: 'missing' as WorkspaceId,
    }))
    expect(missingSource.result).toMatchObject({
      ok: false, error: { code: 'workspace-not-found', details: { workspaceId: 'missing' } },
    })
    const missingAnchor = await api.workspace.insertBefore(request({
      workspaceId: first.workspaceId,
      beforeWorkspaceId: 'missing-anchor' as WorkspaceId,
    }))
    expect(missingAnchor.result).toMatchObject({
      ok: false, error: { code: 'workspace-not-found', details: { workspaceId: 'missing-anchor' } },
    })
    abort.abort()
  })

  it('routes an error inside async workspace-order publication to stream/error without unhandled rejections', async () => {
    const { api, ctx, root } = await harness()
    const first = expectOk(await api.workspace.create(request({ path: stageDir(root, 'order-first') }))).workspace
    const abort = new AbortController()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const stream: AsyncIterator<RpcRequest<HostFrame>> =
        api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
      const next = nextHostFrame(stream)
      const second = expectOk(await api.workspace.create(request({ path: stageDir(root, 'order-second') }))).workspace
      // Allow the stream's initial baseline to settle, then simulate a missing workspace on domain/changed.
      const originalGet = ctx.workspaceRegistry.get.bind(ctx.workspaceRegistry)
      const missingId = 'ghost-workspace' as WorkspaceId
      vi.spyOn(ctx.workspaceRegistry, 'get').mockImplementation((id) => {
        if (id === missingId) return undefined
        return originalGet(id)
      })
      ctx.emit('domain/changed', {
        domain: 'workspace',
        table: '',
        key: '',
        operation: 'put',
        value: {
          initialized: true,
          workspaceIds: [first.workspaceId, second.workspaceId, missingId],
          archivedSessionIds: [],
          archiveRevision: 0,
          pinnedSessionIds: [],
        },
      })
      const frames: HostFrame[] = [(await next).payload]
      while (frames.at(-1)?.type !== 'stream/error') {
        frames.push((await nextHostFrame(stream)).payload)
      }
      expect(frames.at(-1)).toMatchObject({ type: 'stream/error' })
      await new Promise(resolve => setImmediate(resolve))
      expect(unhandled).toEqual([])
    } finally {
      abort.abort()
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('session creation and Workspace membership', () => {
  it('returns the real pinned tail for a reserved create and its retry without reading an archived conversation', async () => {
    const { api, ctx } = await harness()
    Object.assign(ctx.sessionPersistence, { reserveDraft: async ({ sessionId }: { sessionId: SessionId }) => ({ sessionId }) })
    const host = toFetchHandler(api)
    const read = async (path: string, method: string, payload: object) => {
      const response = await host.fetch(`http://host/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'initial-history', method, payload }) })
      expect(response.status).toBe(200)
      const body = await response.json() as { result: {
        ok: boolean
        value?: {
          sessionId?: string
          workspace?: { workspaceId: string }
          initialHistory?: { records: unknown[] }
          records?: unknown[]
        }
        error?: { code: string }
      } }
      return body.result
    }
    try {
      const sessionId = SessionId('reserved-with-initial-history')
      const payload = { sessionId, defaultWorkspace: true, includeInitialHistory: true, draftId: 'draft-reserved' }
      const create = () => read('prepare/v1/session.create', 'session.create', payload)
      const first = await create()
      expect(first.value?.sessionId).toBe(sessionId)
      expect(first.value?.initialHistory?.records).toBeInstanceOf(Array)
      const history = () => read('prepare/v1/session.history', 'session.history', { sessionId, detail: 'conversation' })
      expect(first.value?.initialHistory).toEqual((await history()).value)
      const agent = ctx.agents.get(sessionId)
      if (!agent) throw new Error('Missing prepared Session')
      const message = createUserMessage({ content: [{ type: 'text', text: 'previously persisted turn' }], source: { kind: 'user' } })
      agent.session.append('user/message', message, { surfaceOp: 'append' })
      const retried = await create()
      expect(retried.value?.workspace?.workspaceId).toBe(first.value?.workspace?.workspaceId)
      expect(retried.value?.initialHistory).toEqual((await history()).value)
      expect(JSON.stringify(retried.value?.initialHistory)).toContain('previously persisted turn')
      expectOk(await api.workspace.archiveSession(request({ sessionId })))
      expect((await create()).error?.code).toBe('session-archived')
    } finally { await ctx.fiber.dispose() }
  })

  it('prepares independent sessions in the Host workspace and refuses an archived pane while ordinary history remains readable', async () => {
    const { api, ctx, root } = await harness()
    const host = toFetchHandler(api)
    const call = async (path: string, method: string, payload: object) => {
      const response = await host.fetch(`http://host/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'test-prepare', method, payload }) })
      expect(response.status).toBe(200)
      const body = await response.json() as { result: {
        ok: boolean
        value?: { sessionId: string; workspace?: { path: string; sessionIds: string[] } }
        error?: { code: string }
      } }
      return body.result
    }
    try {
      const create = (sessionId: string) => call('prepare/v1/session.create', 'session.create', { defaultWorkspace: true, sessionId })
      const first = await create('prepared-one')
      expect(first.value?.workspace).toMatchObject({ path: root, sessionIds: ['prepared-one'] })
      expect(await create('prepared-one')).toEqual(first)
      expect((await create('prepared-two')).value?.workspace?.sessionIds).toEqual(['prepared-two'])
      expect((await api.workspace.list(request({}))).result).toMatchObject({ ok: true, value: {
        items: [{ path: root, sessionIds: ['prepared-two', 'prepared-one'] }],
      } })
      expect((await call('prepare/v1/session.create', 'session.create', { defaultWorkspace: true, cwd: root })).error?.code).toBe('bad-request')
      expect((await call('prepare/v1/session.history', 'session.history', { sessionId: 'prepared-one' })).ok).toBe(true)
      expectOk(await api.workspace.archiveSession(request({ sessionId: SessionId('prepared-one') })))
      expect((await call('prepare/v1/session.history', 'session.history', { sessionId: 'prepared-one' })).error?.code).toBe('session-archived')
      expect((await call('session.history', 'session.history', { sessionId: 'prepared-one' })).ok).toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('attaches a preallocated idempotent session while cwd-only sessions stay ungrouped', async () => {
    const { api, ctx, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'project') }))).workspace
    const sessionId = SessionId('session-workspace-preallocated')

    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    expect(expectOk(await api.workspace.list(request({}))).items[0]?.sessionIds).toEqual([sessionId])
    expect(ctx.agents.list().filter(agent => agent.id === sessionId)).toHaveLength(1)

    const ungrouped = SessionId('session-cwd-only')
    expectOk(await api.sessions.create(request({ cwd: workspace.path, sessionId: ungrouped })))
    expect(expectOk(await api.workspace.list(request({}))).items[0]?.sessionIds).toEqual([sessionId])
    expect(expectOk(await api.sessions.list(request({}))).items.map(item => item.sessionId)).toContain(ungrouped)

    const conflict = await api.sessions.create(request({ cwd: join(workspace.path, 'other'), sessionId }))
    expect(conflict.result).toMatchObject({
      ok: false,
      error: { code: 'session-conflict', details: { sessionId, existingCwd: workspace.path } },
    })
    const missing = await api.sessions.create(request({
      workspaceId: 'missing-workspace' as WorkspaceId,
      sessionId: SessionId('session-missing-workspace'),
    }))
    expect(missing.result).toMatchObject({ ok: false, error: { code: 'workspace-not-found' } })
  })

  it('retries attaching a materialized draft on create without a second message', async ({ onTestFinished }) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-apiproxy-draft-')))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const { api, ctx } = await harness(root)
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const sessionId = SessionId('session-draft-retry')
    const draftId = SessionDraftId('draft-retry')
    Object.assign(ctx.sessionPersistence, { reserveDraft: async () => ({ sessionId }) })
    const { workspaceId } = expectOk(await api.workspace.create(request({ path: stageDir(root, 'project') }))).workspace
    const workspace = ctx.workspaceRegistry.list()[0]
    if (workspace === undefined) throw new Error('workspace missing from registry')
    const attach = vi.spyOn(workspace, 'attachSession').mockRejectedValueOnce(new Error('simulated write failure'))
    onTestFinished(() => { attach.mockRestore() })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    onTestFinished(() => { warn.mockRestore() })
    const create = () => api.sessions.create(request({ workspaceId, draftId, sessionId }))
    expectOk(await create())
    expect(attach).not.toHaveBeenCalled()
    const agent = ctx.agents.get(sessionId)
    if (!agent) throw new Error('Missing draft Session')
    onTestFinished(async () => { await agent.ctx.fiber.dispose() })
    const message = createUserMessage({ content: [{ type: 'text', text: 'first turn' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('workspace attach failed')) })
    expect(attach).toHaveBeenCalledOnce()
    expect(workspace.sessionIds).toEqual([])

    expectOk(await create())
    expect(workspace.sessionIds).toEqual([sessionId])
    expect(attach).toHaveBeenCalledTimes(2)
  })

  it('retains a published session when attachment fails and repairs it on retry', async () => {
    const { api, ctx, root } = await harness()
    const created = expectOk(await api.workspace.create(request({ path: stageDir(root, 'project') }))).workspace
    const workspace = ctx.workspaceRegistry.list()[0]
    if (workspace === undefined) throw new Error('workspace missing from registry')
    vi.spyOn(workspace, 'attachSession').mockRejectedValueOnce(new Error('simulated write failure'))
    const sessionId = SessionId('session-attach-retry')

    const failed = await api.sessions.create(request({ workspaceId: created.workspaceId, sessionId }))
    expect(failed.result).toMatchObject({
      ok: false,
      error: { code: 'workspace-attach-failed', details: { sessionId, workspaceId: created.workspaceId } },
    })
    expect(ctx.agents.get(sessionId)).toBeDefined()

    expectOk(await api.sessions.create(request({ workspaceId: created.workspaceId, sessionId })))
    expect(expectOk(await api.workspace.list(request({}))).items[0]?.sessionIds).toEqual([sessionId])
  })
})

describe('Host Workspace increments', () => {
  it('projects subagent origin in attached summaries and creation increments', async () => {
    const { api, ctx } = await harness()
    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const pending = nextHostFrame(stream)
    const childId = SessionId('session-subagent-child')

    ctx.sessions.create(childId, {
      meta: {
        cwd: '/tmp',
        parentSession: SessionId('session-parent'),
        origin: 'subagent',
      },
    })

    expect(await pending).toMatchObject({
      payload: {
        type: 'host/session-added',
        sessionId: childId,
        parentSessionId: 'session-parent',
        origin: 'subagent',
      },
    })
    expect(expectOk(await api.sessions.list(request({}))).items).toContainEqual(
      expect.objectContaining({ sessionId: childId, origin: 'subagent' }),
    )
    const legacyDelegatedId = SessionId('session-delegated-child')
    ctx.sessions.create(legacyDelegatedId, {
      meta: {
        cwd: '/tmp',
        parentSession: SessionId('session-parent'),
        delegationDepth: 1,
      },
    })
    const forkedId = SessionId('session-forked-child')
    ctx.sessions.create(forkedId, {
      meta: {
        cwd: '/tmp',
        parentSession: SessionId('session-parent'),
        delegationDepth: 0,
      },
    })
    const listed = expectOk(await api.sessions.list(request({}))).items
    expect(listed).toContainEqual(
      expect.objectContaining({ sessionId: legacyDelegatedId, origin: 'subagent' }),
    )
    const forkedItem = listed.find(item => item.sessionId === forkedId)
    expect(forkedItem).toMatchObject({ sessionId: forkedId, parentSessionId: 'session-parent' })
    expect(forkedItem?.origin).toBeUndefined()
    abort.abort()
  })

  it('streams committed Workspace and Session increments after empty baselines', async () => {
    const { api, root } = await harness()
    expect(expectOk(await api.workspace.list(request({}))).items).toEqual([])
    expect(expectOk(await api.sessions.list(request({}))).items).toEqual([])

    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const workspaceIncrement = nextHostFrame(stream)
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'project') }))).workspace
    expect(await workspaceIncrement).toMatchObject({
      payload: { type: 'host/workspace-changed', workspace: { workspaceId: workspace.workspaceId } },
    })

    const sessionId = SessionId('session-streamed-workspace')
    const pending = nextHostFrame(stream)
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    const increments: HostFrame[] = []
    increments.push((await pending).payload)
    while (increments.length < 2) {
      const next = await stream.next()
      if (next.done === true) throw new Error('Host stream ended before both increments')
      increments.push(next.value.payload)
    }
    expect(increments.find(increment => increment.type === 'host/session-added')).toMatchObject({
      // A just-created session has no events: the frame constantly carries blank:true.
      type: 'host/session-added', sessionId, blank: true, cwd: workspace.path,
    })
    const workspaceChanged = increments.find(
      (increment): increment is Extract<HostFrame, { type: 'host/workspace-changed' }> =>
        increment.type === 'host/workspace-changed',
    )
    expect(workspaceChanged?.workspace.sessionIds).toEqual([sessionId])
    abort.abort()
  })

  it('does not publish a Workspace whose registry-order commit fails', async () => {
    const { api, storageDomain, root } = await harness()
    const domain = storageDomain.get('workspace')
    if (domain === undefined) throw new Error('workspace domain is not open')
    vi.spyOn(domain.global, 'set').mockRejectedValueOnce(new Error('simulated registry order failure'))
    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const next = stream.next()

    const failed = await api.workspace.create(request({ path: stageDir(root, 'ghost') }))
    expect(failed.result.ok).toBe(false)
    expect(expectOk(await api.workspace.list(request({}))).items).toEqual([])
    abort.abort()
    expect(await next).toMatchObject({ done: true })
  })

  it('deletes the registration, keeps its session and folder, and streams one removal', async () => {
    const { api, ctx, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'delete-me') }))).workspace
    const sessionId = SessionId('session-kept-after-workspace-delete')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))

    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const removed = nextHostFrame(stream)
    expectOk(await api.workspace.delete(request({ workspaceId: workspace.workspaceId })))
    expect(await removed).toMatchObject({
      payload: { type: 'host/workspace-removed', workspaceId: workspace.workspaceId },
    })
    expect(expectOk(await api.workspace.list(request({}))).items).toEqual([])
    expect(expectOk(await api.sessions.list(request({}))).items.map(item => item.sessionId)).toContain(sessionId)
    expect(ctx.agents.get(sessionId)).toBeDefined()
    expect(existsSync(workspace.path)).toBe(true)

    const missing = await api.workspace.delete(request({ workspaceId: workspace.workspaceId }))
    expect(missing.result).toMatchObject({
      ok: false,
      error: { code: 'workspace-not-found', details: { workspaceId: workspace.workspaceId } },
    })

    const reregistered = expectOk(await api.workspace.create(request({ path: workspace.path }))).workspace
    expect(reregistered.workspaceId).not.toBe(workspace.workspaceId)
    expect(reregistered.path).toBe(workspace.path)
    expect(reregistered.sessionIds).toEqual([])
    expect(expectOk(await api.sessions.list(request({}))).items.map(item => item.sessionId)).toContain(sessionId)
    abort.abort()
  })

  it('archives a session into the global set, keeps its accounting, and streams the set once', async () => {
    const { api, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'archive-home') }))).workspace
    const sessionId = SessionId('session-to-archive')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    expect(expectOk(await api.workspace.list(request({}))).archivedSessionIds).toEqual([])

    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const changed = nextHostFrame(stream)
    expect(expectOk(await api.workspace.archiveSession(request({ sessionId }))).archivedSessionIds)
      .toEqual([sessionId])
    expect(await changed).toMatchObject({
      payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [sessionId] },
    })

    // Accounting and the session itself are untouched; list re-baselines the set.
    const listed = expectOk(await api.workspace.list(request({})))
    expect(listed.archivedSessionIds).toEqual([sessionId])
    expect(listed.items[0]?.sessionIds).toEqual([sessionId])
    expect(expectOk(await api.sessions.list(request({}))).items.map(item => item.sessionId)).toContain(sessionId)

    // The idempotent repeat emits no second frame: the next observed frame is
    // the workspace-changed of a later attach, not another archive snapshot.
    const after = nextHostFrame(stream)
    expect(expectOk(await api.workspace.archiveSession(request({ sessionId }))).archivedSessionIds)
      .toEqual([sessionId])
    const otherSession = SessionId('session-after-archive')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId: otherSession })))
    expect((await after).payload.type).not.toBe('host/archived-sessions-changed')

    const missing = await api.workspace.archiveSession(request({ sessionId: SessionId('session-ghost') }))
    expect(missing.result).toMatchObject({
      ok: false,
      error: { code: 'session-not-found', details: { sessionId: 'session-ghost' } },
    })
    abort.abort()
  })

  it('refuses prompts on an archived session', async () => {
    const { api, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'archive-prompt') }))).workspace
    const sessionId = SessionId('session-prompt-archived')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    expectOk(await api.workspace.archiveSession(request({ sessionId })))

    // A client may hold a stale mounted view until the archive baseline
    // lands; the admission check is the durable refusal.
    const refused = await api.sessions.prompt(request({
      sessionId, mode: 'queue', content: [{ type: 'text', text: 'still typing' }],
    }))
    expect(refused.result).toMatchObject({
      ok: false,
      error: { code: 'session-archived', details: { sessionId } },
    })
  })

  it('unarchives a session, streams the set once, and no-ops ids outside the set', async () => {
    const { api, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'unarchive-home') }))).workspace
    const sessionId = SessionId('session-to-unarchive')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    expectOk(await api.workspace.archiveSession(request({ sessionId })))

    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const changed = nextHostFrame(stream)
    expect(expectOk(await api.workspace.unarchiveSession(request({ sessionId }))).archivedSessionIds)
      .toEqual([])
    expect(await changed).toMatchObject({
      payload: { type: 'host/archived-sessions-changed', archivedSessionIds: [] },
    })
    expect(expectOk(await api.workspace.list(request({}))).archivedSessionIds).toEqual([])

    // Idempotent like the registry operation: repeating the restore, and
    // restoring an id that was never archived, both resolve with the current
    // set and emit no frame.
    const after = nextHostFrame(stream)
    expect(expectOk(await api.workspace.unarchiveSession(request({ sessionId }))).archivedSessionIds)
      .toEqual([])
    expect(expectOk(await api.workspace.unarchiveSession(request({ sessionId: SessionId('session-free') })))
      .archivedSessionIds).toEqual([])
    const otherSession = SessionId('session-after-unarchive')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId: otherSession })))
    expect((await after).payload.type).not.toBe('host/archived-sessions-changed')
    abort.abort()
  })

  it('pins a session to the front of the registry set, streams it once, and refuses archived or missing ids', async () => {
    const { api, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'pin-home') }))).workspace
    const sessionId = SessionId('session-to-pin')
    const otherId = SessionId('session-pinned-later')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId: otherId })))
    expect(expectOk(await api.workspace.list(request({}))).pinnedSessionIds).toEqual([])

    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const changed = nextHostFrame(stream)
    expect(expectOk(await api.workspace.pinSession(request({ sessionId }))).pinnedSessionIds)
      .toEqual([sessionId])
    expect(await changed).toMatchObject({
      payload: { type: 'host/pinned-sessions-changed', pinnedSessionIds: [sessionId] },
    })

    // A newer pin fronts the complete ordered set; list re-baselines it.
    const second = nextHostFrame(stream)
    expect(expectOk(await api.workspace.pinSession(request({ sessionId: otherId }))).pinnedSessionIds)
      .toEqual([otherId, sessionId])
    expect((await second).payload).toMatchObject({
      type: 'host/pinned-sessions-changed', pinnedSessionIds: [otherId, sessionId],
    })
    expect(expectOk(await api.workspace.list(request({}))).pinnedSessionIds).toEqual([otherId, sessionId])

    // An already-pinned id resolves as a no-op: the next observed frames are a
    // later attach's, not another pin snapshot.
    const after = nextHostFrame(stream)
    expect(expectOk(await api.workspace.pinSession(request({ sessionId }))).pinnedSessionIds)
      .toEqual([otherId, sessionId])
    const markerSession = SessionId('session-after-repin')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId: markerSession })))
    expect((await after).payload.type).not.toBe('host/pinned-sessions-changed')
    // The attach emits its session-added + workspace-changed pair: drain the
    // second increment so the unpin observation starts from a clean stream.
    expect((await nextHostFrame(stream)).payload.type).not.toBe('host/pinned-sessions-changed')

    // Unpinning echoes the remaining set; a repeat is a silent no-op.
    const unpinned = nextHostFrame(stream)
    expect(expectOk(await api.workspace.unpinSession(request({ sessionId: otherId }))).pinnedSessionIds)
      .toEqual([sessionId])
    expect((await unpinned).payload).toMatchObject({
      type: 'host/pinned-sessions-changed', pinnedSessionIds: [sessionId],
    })
    expect(expectOk(await api.workspace.unpinSession(request({ sessionId: otherId }))).pinnedSessionIds)
      .toEqual([sessionId])

    // Archiving drops the pin in the same durable write: both snapshots stream.
    const archived = nextHostFrame(stream)
    const pinDropped = nextHostFrame(stream)
    expectOk(await api.workspace.archiveSession(request({ sessionId })))
    const drops = [await archived, await pinDropped]
    expect(drops.map(envelope => envelope.payload.type))
      .toEqual(['host/archived-sessions-changed', 'host/pinned-sessions-changed'])
    expect(drops[1]).toMatchObject({ payload: { pinnedSessionIds: [] } })

    const deniedArchived = await api.workspace.pinSession(request({ sessionId }))
    expect(deniedArchived.result).toMatchObject({
      ok: false, error: { code: 'session-archived', details: { sessionId } },
    })
    const missing = await api.workspace.pinSession(request({ sessionId: SessionId('session-ghost') }))
    expect(missing.result).toMatchObject({
      ok: false, error: { code: 'session-not-found', details: { sessionId: 'session-ghost' } },
    })
    abort.abort()
  })
})

describe('archived session input admission', () => {
  it('refuses prompt input on a session archived during the execution stamp', async () => {
    const { api, ctx, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'archive-stamp') }))).workspace
    const sessionId = SessionId('session-archived-mid-prompt')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) throw new Error('created session has no attached agent')
    const followup = vi.spyOn(agent, 'followup')
    const steer = vi.spyOn(agent, 'steer')
    let promptSettled: Promise<void> | undefined
    const gate = Promise.withResolvers<undefined>()
    try {
      const started = Promise.withResolvers<undefined>()
      ctx.provide('executionAuthority', {
        stamp: async (_session: Session, message: unknown) => {
          started.resolve(undefined)
          await gate.promise
          return message
        },
      } as never)

      const prompt = api.sessions.prompt(request({
        sessionId, mode: 'queue', content: [{ type: 'text', text: 'still typing' }],
      }))
      promptSettled = prompt.then(() => undefined, () => undefined)
      await Promise.race([
        started.promise,
        prompt.then(() => { throw new Error('prompt completed before the execution stamp') }),
      ])
      expectOk(await api.workspace.archiveSession(request({ sessionId })))
      gate.resolve(undefined)
      const response = await prompt
      expect(response.result).toMatchObject({
        ok: false,
        error: {
          code: 'session-archived',
          message: `session ${sessionId} is archived; unarchive it before sending input`,
          details: { sessionId },
        },
      })
      expect(followup).not.toHaveBeenCalled()
      expect(steer).not.toHaveBeenCalled()
    } finally {
      gate.resolve(undefined)
      await promptSettled
    }
  })

  it('refuses queue edit and steer on a session archived during the execution stamp', async () => {
    for (const kind of ['edit', 'steer'] as const) {
      const { api, ctx, root } = await harness()
      const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, `archive-${kind}`) }))).workspace
      const sessionId = SessionId(`session-archived-mid-${kind}`)
      expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
      const agent = ctx.agents.get(sessionId)
      if (agent === undefined) throw new Error('created session has no attached agent')
      // Steer requires a running target; the archive call below stops activity.
      if (kind === 'steer') Object.assign(agent, { status: 'running' })
      const message = createUserMessage({
        content: [{ type: 'text', text: 'queued' }],
        source: { kind: 'user' },
      })
      agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
      await vi.waitFor(() => { expect(agent.inbox.nextTurn.map(row => row.id)).toContain(message.id) })
      let updatedSettled: Promise<void> | undefined
      const gate = Promise.withResolvers<undefined>()
      try {
        const started = Promise.withResolvers<undefined>()
        ctx.provide('executionAuthority', {
          stamp: async (_session: Session, stamped: unknown) => {
            started.resolve(undefined)
            await gate.promise
            return stamped
          },
        } as never)
        const steer = vi.spyOn(agent, 'steer')
        const replace = vi.spyOn(agent.inbox, 'replace')
        const remove = vi.spyOn(agent.inbox, 'remove')

        const updated = api.sessions.updateQueue(request({
          sessionId,
          itemId: message.id,
          action: kind === 'edit'
            ? { kind: 'edit', content: [{ type: 'text', text: 'edited' }] }
            : { kind: 'steer' },
        }))
        updatedSettled = updated.then(() => undefined, () => undefined)
        await Promise.race([
          started.promise,
          updated.then(() => { throw new Error('queue update completed before the execution stamp') }),
        ])
        expectOk(await api.workspace.archiveSession(request({ sessionId, stopActivity: true })))
        gate.resolve(undefined)
        const response = await updated
        expect(response.result).toMatchObject({
          ok: false,
          error: {
            code: 'session-archived',
            message: `session ${sessionId} is archived; unarchive it before sending input`,
            details: { sessionId },
          },
        })
        expect(replace).not.toHaveBeenCalled()
        expect(remove).not.toHaveBeenCalled()
        expect(steer).not.toHaveBeenCalled()
        expect(agent.inbox.nextTurn.map(row => row.id)).toEqual([message.id])
      } finally {
        gate.resolve(undefined)
        await updatedSettled
      }
    }
  })

  it('denies queue edits on an already archived session before resolving its Agent', async () => {
    const { api, ctx, root } = await harness()
    const workspace = expectOk(await api.workspace.create(request({ path: stageDir(root, 'archive-first') }))).workspace
    const sessionId = SessionId('session-already-archived')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) throw new Error('created session has no attached agent')
    const message = createUserMessage({
      content: [{ type: 'text', text: 'queued' }],
      source: { kind: 'user' },
    })
    agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
    await vi.waitFor(() => { expect(agent.inbox.nextTurn.map(row => row.id)).toContain(message.id) })
    const stamp = vi.fn(async (_session: Session, stamped: unknown) => stamped)
    ctx.provide('executionAuthority', { stamp } as never)
    expectOk(await api.workspace.archiveSession(request({ sessionId })))

    const edited = await api.sessions.updateQueue(request({
      sessionId, itemId: message.id, action: { kind: 'edit', content: [{ type: 'text', text: 'edited' }] },
    }))
    expect(edited.result).toMatchObject({
      ok: false,
      error: {
        code: 'session-archived',
        message: `session ${sessionId} is archived; unarchive it before sending input`,
        details: { sessionId },
      },
    })
    expect(stamp).not.toHaveBeenCalled()

    // Removal and cancel stay allowed so queued work can still be released.
    const removed = await api.sessions.updateQueue(request({
      sessionId, itemId: message.id, action: { kind: 'remove' },
    }))
    expect(removed.result).toMatchObject({ ok: true })
    expect(agent.inbox.nextTurn).toEqual([])
    const cancel = vi.spyOn(agent, 'cancel')
    const cancelled = await api.sessions.cancel(request({ sessionId }))
    expect(cancelled.result).toMatchObject({ ok: true })
    expect(cancel).toHaveBeenCalledOnce()
  })
})
