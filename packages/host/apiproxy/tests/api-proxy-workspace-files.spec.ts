import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, posix, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createWorkspaceFilesApi, subscribeWorkspaceFileChanges } from '../src/workspace-files.ts'
import { createWorkspaceChangesApi } from '../src/workspace-changes.ts'
import { createApiProxy } from '../src/api-proxy.ts'
import type { RpcError, RpcRequest } from '../src/api/rpc.ts'
import { RpcId } from '../src/api/rpc.ts'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { FsError, FsVersion } from '@deepseek-ai/dsh-fs'
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import { collaborationCapabilities, CollaborationError } from '@deepseek-ai/dsh-collaboration'
import type { CollaborationAuthority } from '@deepseek-ai/dsh-collaboration'
import { environmentForAgent } from '@deepseek-ai/dsh-agent-preset-registry'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { workspaceFilesReadBytesRequestSchema } from '../src/api/workspace-files.schema.ts'

const realmEnvironment = vi.hoisted(() => ({ real: undefined as unknown }))
vi.mock('@deepseek-ai/dsh-agent-preset-registry', async (importOriginal) => {
  const original = await importOriginal<typeof import('@deepseek-ai/dsh-agent-preset-registry')>()
  realmEnvironment.real = original.environmentForAgent
  return { ...original, environmentForAgent: vi.fn(original.environmentForAgent) }
})
const realmFsFor = vi.mocked(environmentForAgent)

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const dispose of cleanups.splice(0).reverse()) await dispose() })
afterEach(() => { realmFsFor.mockImplementation(realmEnvironment.real as never) })

const request = <P>(payload: P): RpcRequest<P> => ({ rpcId: RpcId('workspace-files-test'), payload })

it('rejects an oversized complete file before reading a byte window and admits the exact cap', async () => {
  const { api, ctx, root, session } = await harness({ maxBytes: 4 })
  writeFileSync(join(root, 'bounded.bin'), 'abcdefgh')
  const read = vi.spyOn(ctx.fs, 'readByteRange')
  const payload = { sessionId: session.id, path: 'bounded.bin', maxFileBytes: 7 }
  const rejected = await api.workspaceFiles.readBytes(request(payload), new AbortController().signal)
  expect(rejected.result).toMatchObject({ ok: false, error: { code: 'workspace-file/too-large' } })
  expect(read).not.toHaveBeenCalled()
  const accepted = expectOk(await api.workspaceFiles.readBytes(request({ ...payload, maxFileBytes: 8 }), new AbortController().signal))
  expect(Buffer.from(accepted.bytes, 'base64').toString()).toBe('abcd')
  expect(accepted.eof).toBe(false)
  expect(read).toHaveBeenCalledOnce()
})

it('bounds Session media reads and checks participant access again before returning bytes', async () => {
  const access = authority('ro')
  const allow = access.authorize.bind(access)
  let readable = true
  const authorize = vi.fn((...args: Parameters<CollaborationAuthority['authorize']>) => {
    if (!readable) return Promise.reject(new CollaborationError('forbidden'))
    return allow(...args)
  })
  const { api, ctx, root, session } = await harness({ authority: { ...access, authorize } })
  const media = api.downloads.workspaceMedia?.bind(api.downloads)
  if (media === undefined) throw new Error('workspace media reader unavailable')
  const file = join(root, 'preview.png')
  writeFileSync(file, 'media')
  const input = { sessionId: session.id, path: file, maxBytes: 5, head: false }
  const signal = new AbortController().signal
  const read = vi.spyOn(ctx.fs, 'readByteRange')
  await expect(media({ ...input, maxBytes: 4 }, signal)).resolves.toMatchObject({
    ok: false, error: { code: 'workspace-file/too-large', details: { limit: 4 } },
  })
  await expect(media({ ...input, head: true }, signal)).resolves.toEqual({ ok: true, value: { path: 'preview.png', size: 5 } })
  expect(read).not.toHaveBeenCalled()
  await expect(media(input, signal)).resolves.toEqual({ ok: true, value: { path: 'preview.png', size: 5, bytes: Buffer.from('media') } })
  const readFile = ctx.fs.readByteRange.bind(ctx.fs)
  read.mockImplementationOnce(async (...args) => {
    const bytes = await readFile(...args)
    readable = false
    return bytes
  })
  await expect(media(input, signal)).resolves.toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
})

it('handles media providers with no byte count and stops a read beyond the limit', async () => {
  const { api, ctx, root, session } = await harness()
  const media = api.downloads.workspaceMedia?.bind(api.downloads)
  if (media === undefined) throw new Error('workspace media reader unavailable')
  const path = join(root, 'preview')
  writeFileSync(path, 'preview')
  const input = { sessionId: session.id, maxBytes: 6, head: false }
  const signal = new AbortController().signal
  await expect(media({ ...input, path: 'preview' }, signal)).resolves.toMatchObject({
    ok: false, error: { code: 'workspace-file/outside-workspace' },
  })
  await expect(media({ ...input, path: join(`${root}-sibling`, 'preview') }, signal)).resolves.toMatchObject({
    ok: false, error: { code: 'workspace-file/outside-workspace' },
  })
  await expect(media({ ...input, path: root }, signal)).resolves.toMatchObject({
    ok: false, error: { code: 'workspace-file/not-regular-file' },
  })

  const stat = ctx.fs.stat.bind(ctx.fs)
  vi.spyOn(ctx.fs, 'stat').mockImplementation(async (...args) => {
    const info = await stat(...args)
    if (info?.type !== 'file') return info
    return { type: info.type, version: info.version }
  })
  const read = vi.spyOn(ctx.fs, 'readByteRange')
  await expect(media({ ...input, path, head: true }, signal)).resolves.toEqual({ ok: true, value: { path: 'preview' } })
  expect(read).not.toHaveBeenCalled()
  await expect(media({ ...input, path }, signal)).resolves.toMatchObject({
    ok: false, error: { code: 'workspace-file/too-large', details: { limit: 6 } },
  })
  expect(read).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ length: 7 }), expect.any(AbortSignal))
})

it('resolves media recorded in a Windows Session header', async () => {
  const { ctx, root, session, headers } = await harness()
  const cwd = String.raw`C:\review`
  const sessionId = SessionId('windows-preview')
  headers.set(sessionId, { ...session.header, id: sessionId, cwd })
  const validateRoot = vi.fn(async () => root)
  const files = createWorkspaceFilesApi(ctx, {
    maxBytes: undefined, maxLines: undefined, maxEntries: undefined,
    authorize: async () => ({ authority: undefined }),
    validateRoot,
    principalSignal: signal => signal,
  })
  writeFileSync(join(root, 'preview'), 'fixture')
  const result = await files.readMedia({
    sessionId, path: String.raw`C:\review\preview`, head: true, maxBytes: 20,
  }, new AbortController().signal)
  expect(result).toEqual({ ok: true, value: { path: 'preview', size: 7 } })
  expect(validateRoot).toHaveBeenCalledWith(cwd, undefined)
})

it.skipIf(process.platform === 'win32')('reads native POSIX media names without applying the portable RPC path grammar', async () => {
  const { api, root, session } = await harness()
  const read = api.downloads.workspaceMedia?.bind(api.downloads)
  if (read === undefined) throw new Error('Workspace media reader unavailable')
  for (const name of ['weekly:report.png', 'visited\\place.png']) {
    const path = join(root, name)
    const bytes = Buffer.from(name)
    writeFileSync(path, bytes)
    await expect(read({ sessionId: session.id, path, head: false, maxBytes: 1024 }, new AbortController().signal))
      .resolves.toEqual({ ok: true, value: { path: name, size: bytes.length, bytes } })
  }
})

it.skipIf(process.platform === 'win32').each([
  { segments: ['~'] },
  { segments: ['~', 'preview.png'] },
  { segments: ['  ', 'preview.png'] },
])('preserves literal workspace path segments $segments in a media preview', async ({ segments }) => {
  const { api, ctx, root, session } = await harness()
  const read = api.downloads.workspaceMedia?.bind(api.downloads)
  if (read === undefined) throw new Error('Workspace media reader unavailable')
  const path = join(root, ...segments)
  mkdirSync(join(root, ...segments.slice(0, -1)), { recursive: true })
  writeFileSync(path, 'media')
  const authorize = vi.fn()
  ctx.on('workspace-files/authorize', authorize)
  await expect(read({ sessionId: session.id, path, head: false, maxBytes: 1024 }, new AbortController().signal))
    .resolves.toEqual({ ok: true, value: { path: segments.join('/'), size: 5, bytes: Buffer.from('media') } })
  expect(authorize.mock.calls).toEqual([[session.id, path], [session.id, path]])
})

it('validates the optional complete-file byte cap at the wire parser', () => {
  const payload = { sessionId: 'workspace-files-session', path: 'bounded.bin' }
  for (const maxFileBytes of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '8']) {
    expect(workspaceFilesReadBytesRequestSchema.safeParse({ ...payload, maxFileBytes }).success).toBe(false)
  }
  expect(workspaceFilesReadBytesRequestSchema.parse({ ...payload, maxFileBytes: 0 })).toMatchObject({ maxFileBytes: 0 })
  expect(workspaceFilesReadBytesRequestSchema.parse(payload)).toEqual(payload)
})

function expectOk<T>(response: { result: { ok: true; value: T } | { ok: false; error: unknown } }): T {
  expect(response.result.ok).toBe(true)
  if (!response.result.ok) throw new Error('expected successful response')
  return response.result.value
}

async function harness(options: {
  authority?: CollaborationAuthority
  maxBytes?: number
  maxLines?: number
  maxEntries?: number
  workspace?: string
} = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-workspace-files-')))
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }) })
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const domain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', domain)
  ctx.provide('storageDomain', domain)
  const headers = new Map<SessionId, import('@deepseek-ai/dsh-session').SessionHeader>()
  const readHeader = vi.fn((id: SessionId) => Promise.resolve(headers.get(id)))
  ctx.provide('sessionPersistence', { list: () => Promise.resolve([]), readHeader,
    listHeaders: () => Promise.resolve([]),
  } as never)
  const filesystem = ctx.plugin(LocalFileSystem, { cwd: root })
  await filesystem
  await ctx.plugin(WorkspaceRegistry)
  if (options.authority !== undefined) ctx.provide('collaboration', { capture: () => options.authority } as never)
  const api = createApiProxy(ctx, { cwd: options.workspace ?? root, defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
    ...(options.maxBytes === undefined ? {} : { workspaceFileMaxBytes: options.maxBytes }),
    ...(options.maxLines === undefined ? {} : { workspaceFileMaxLines: options.maxLines }),
    ...(options.maxEntries === undefined ? {} : { workspaceFileMaxEntries: options.maxEntries }),
  })
  const session = ctx.sessions.create(SessionId('workspace-files-session'), { meta: { cwd: options.workspace ?? root } })
  return { api, ctx, root, session, headers, readHeader, filesystem }
}

function authority(mode: 'ro' | 'rw'): CollaborationAuthority {
  return {
    participant: { userId: 1, username: 'alice', displayName: 'Alice', role: 'user', scope: { kind: 'project', projectId: 7, projectName: 'Project', mode } },
    expiresAt: Date.now() + 60_000,
    signal: new AbortController().signal,
    capabilities() { return collaborationCapabilities(this.participant) },
    authorize: async sessionId => ({ sessionId, rootSessionId: sessionId, canRead: true, canWrite: mode === 'rw', canManage: false, mode }),
    readableSessionIds: async ids => new Set(ids),
    claimInteraction: async () => false,
  }
}

it('publishes only the latest complete pin order when a previous project read finishes late', async () => {
  const access = authority('rw')
  const { api, ctx, session } = await harness({ authority: access })
  const next = ctx.sessions.create(SessionId('second-pinned-session'))
  const reading = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  access.readableSessionIds = async (ids) => {
    if (ids.length === 1 && ids[0] === session.id) {
      reading.resolve(undefined)
      await release.promise
    }
    return new Set(ids)
  }
  const owner = new AbortController()
  const stream = api.events.host(request({}), owner.signal)[Symbol.asyncIterator]()
  try {
    const published = stream.next()
    await ctx.workspaceRegistry.pinSession(session.id)
    await reading.promise
    await ctx.workspaceRegistry.pinSession(next.id)
    expect((await published).value).toMatchObject({ payload: { type: 'host/pinned-sessions-changed', pinnedSessionIds: [next.id, session.id] } })
    release.resolve(undefined)
    await new Promise<undefined>(resolve => setImmediate(resolve, undefined))
    await ctx.workspaceRegistry.unpinSession(session.id)
    expect((await stream.next()).value).toMatchObject({ payload: { type: 'host/pinned-sessions-changed', pinnedSessionIds: [next.id] } })
  } finally {
    release.resolve(undefined)
    owner.abort()
    await stream.return?.()
  }
})

describe('workspaceFiles RPC', () => {
  it.each(['stat', 'changes', 'desktop'] as const)('releases the deadline after a successful %s call on a live connection', async (method) => {
    const access = authority('rw')
    const { api, root, session } = await harness({ authority: access })
    const sessionId = session.id
    const caller = new AbortController()
    writeFileSync(join(root, 'notes.txt'), 'notes')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const initial = vi.getTimerCount()
      if (method === 'stat') expectOk(await api.workspaceFiles.stat(request({ sessionId, path: 'notes.txt' }), caller.signal))
      else if (method === 'changes') expectOk(await api.workspaceChanges.summary(request({ sessionId, seq: 0 }), caller.signal))
      else expectOk(await api.desktop.status(request({ sessionId }), caller.signal))
      expect(caller.signal.aborted).toBe(false)
      expect(access.signal.aborted).toBe(false)
      expect(vi.getTimerCount()).toBe(initial)
    } finally {
      caller.abort()
      vi.useRealTimers()
    }
  })

  it('lists and reads bounded text and byte windows without exposing a host path', async () => {
    const { api, root, session } = await harness()
    writeFileSync(join(root, 'notes.txt'), 'one\ntwo\nthree\n')
    writeFileSync(join(root, 'data.bin'), Buffer.from([0, 1, 2, 3]))
    const listed = expectOk(await api.workspaceFiles.list(request({ sessionId: session.id })))
    expect(listed.path).toBe('.')
    expect(listed.entries.map(entry => entry.path)).toEqual(['data.bin', 'notes.txt'])
    expect(JSON.stringify(listed)).not.toContain(root)
    const stat = expectOk(await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'notes.txt' })))
    expect(stat).toMatchObject({ path: 'notes.txt', type: 'file', bytes: 14 })
    const page = expectOk(await api.workspaceFiles.read(request({ sessionId: session.id, path: 'notes.txt', offset: 2, limit: 1 }), new AbortController().signal))
    expect(page.text).toBe('two\n')
    expect(page.eof).toBe(false)
    const window = expectOk(await api.workspaceFiles.readBytes(request({ sessionId: session.id, path: 'data.bin', offset: 1, length: 2 }), new AbortController().signal))
    expect(Buffer.from(window.bytes, 'base64')).toEqual(Buffer.from([1, 2]))
    const limited = expectOk(await api.workspaceFiles.list(request({ sessionId: session.id, maxEntries: 1 })))
    expect(limited.entries).toHaveLength(1)
    expect(limited.truncated).toBe(true)
  })

  it.each([
    { name: 'terminated final line', chunks: ['first\nsecond\n'], eof: true, consumed: 1 },
    { name: 'unterminated final line', chunks: ['first\nsecond'], eof: true, consumed: 1 },
    { name: 'split final newline and empty chunks', chunks: ['first\nsec', '', 'ond', '\n', ''], eof: true, consumed: 5 },
    { name: 'following line in the same chunk', chunks: ['first\nsecond\nthird\n', 'unread'], eof: false, consumed: 1 },
    { name: 'following line after empty chunks', chunks: ['first\nsecond\n', '', 'third\n', 'unread'], eof: false, consumed: 3 },
    { name: 'following empty line', chunks: ['first\nsecond\n', '\n', 'unread'], eof: false, consumed: 2 },
  ])('reports text-page EOF for $name without including the next line', async ({ chunks, eof, consumed }) => {
    const { api, ctx, root, session } = await harness({ maxLines: 2 })
    writeFileSync(join(root, 'lines.txt'), chunks.join(''))
    let reads = 0
    const closed = vi.fn()
    vi.spyOn(ctx.fs, 'streamText').mockImplementation(async () => (async function* () {
      try {
        for (const chunk of chunks) { reads += 1; yield chunk }
      } finally { closed() }
    })())
    const page = expectOk(await api.workspaceFiles.read(
      request({ sessionId: session.id, path: 'lines.txt' }), new AbortController().signal))
    expect(page).toMatchObject({ offset: 1, limit: 2, eof })
    expect(page.text).toBe(chunks.join('').endsWith('second') ? 'first\nsecond' : 'first\nsecond\n')
    expect(reads).toBeLessThanOrEqual(consumed)
    expect(closed).toHaveBeenCalledOnce()
  })

  it('drains directory metadata reads before returning a failed listing', async () => {
    const { api, ctx, root, session } = await harness()
    for (const name of ['a', 'b']) writeFileSync(join(root, name), '')
    const bothStarted: PromiseWithResolvers<void> = Promise.withResolvers()
    const drained: PromiseWithResolvers<void> = Promise.withResolvers()
    const cancelled: PromiseWithResolvers<void> = Promise.withResolvers()
    const original = ctx.fs.lstat.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (path, options, signal) => {
      if (path === 'a') {
        await bothStarted.promise
        throw new Error('metadata unavailable')
      }
      if (path === 'b') {
        signal?.addEventListener('abort', () => { cancelled.resolve() }, { once: true })
        bothStarted.resolve()
        await drained.promise
        return
      }
      return original(path, options, signal)
    })
    const done = vi.fn()
    const listing = api.workspaceFiles.list(request({ sessionId: session.id })).then((result) => { done(); return result })
    try {
      await Promise.race([cancelled.promise, listing])
      expect(done).not.toHaveBeenCalled()
    } finally {
      drained.resolve()
    }
    expect((await listing).result.ok).toBe(false)
  })

  it('reports EOF for an exact terminal text page starting after line one', async () => {
    const { api, root, session } = await harness({ maxLines: 2 })
    writeFileSync(join(root, 'lines.txt'), 'first\nsecond\nthird\nfourth\n')
    const page = expectOk(await api.workspaceFiles.read(
      request({ sessionId: session.id, path: 'lines.txt', offset: 3 }), new AbortController().signal))
    expect(page).toMatchObject({ offset: 3, limit: 2, text: 'third\nfourth\n', eof: true })
  })

  it('does not count or validate the unrequested line used to detect text-page continuation', async () => {
    const { api, ctx, root, session } = await harness({ maxBytes: 2, maxLines: 1 })
    writeFileSync(join(root, 'lines.txt'), 'a\n\0outside')
    vi.spyOn(ctx.fs, 'streamText').mockImplementation(async () => (async function* () {
      yield 'a\n'
      yield '\0outside'
      throw new Error('the remaining unrequested file must not be read')
    })())
    const page = expectOk(await api.workspaceFiles.read(
      request({ sessionId: session.id, path: 'lines.txt' }), new AbortController().signal))
    expect(page).toMatchObject({ text: 'a\n', limit: 1, eof: false })
  })

  it('cancels text-page continuation detection and closes the provider iterator', async () => {
    const { api, ctx, root, session } = await harness({ maxLines: 2 })
    writeFileSync(join(root, 'lines.txt'), 'first\nsecond\nthird\n')
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const controller = new AbortController()
    const closed = vi.fn()
    vi.spyOn(ctx.fs, 'streamText').mockImplementation(async () => (async function* () {
      try {
        yield 'first\nsecond\n'
        entered.resolve(undefined)
        await release.promise
        yield 'third\n'
      } finally { closed() }
    })())
    const pending = api.workspaceFiles.read(request({ sessionId: session.id, path: 'lines.txt' }), controller.signal)
    cleanups.push(async () => { controller.abort(); release.resolve(undefined); await pending })
    await entered.promise
    controller.abort()
    release.resolve(undefined)
    expect((await pending).result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(closed).toHaveBeenCalledOnce()
  })

  it('rejects a version change observed during text-page continuation detection', async () => {
    const { api, ctx, root, session } = await harness({ maxLines: 2 })
    const path = join(root, 'lines.txt')
    writeFileSync(path, 'first\nsecond\nthird\n')
    const payload = { sessionId: session.id, path: 'lines.txt' }
    const metadata = expectOk(await api.workspaceFiles.stat(request(payload)))
    vi.spyOn(ctx.fs, 'streamText').mockImplementation(async () => (async function* () {
      yield 'first\nsecond\n'
      writeFileSync(path, 'changed\n')
      yield 'third\n'
    })())
    const result = await api.workspaceFiles.read(request({ ...payload, version: metadata.version }), new AbortController().signal)
    expect(result.result).toMatchObject({ ok: false, error: { code: 'workspace-file/stale-version' } })
  })

  it('authorizes and reads a project in provider coordinates without resolving its path on the Host', async () => {
    const workspace = '/execution-only/project'
    const { api, ctx, root, session } = await harness({ authority: authority('ro'), workspace })
    writeFileSync(join(root, 'remote.txt'), 'provider content')
    const fs = ctx.fs
    vi.spyOn(fs, 'processPathFromHostPath').mockReturnValue(undefined)
    const resolve = fs.resolve.bind(fs)
    const processPath = fs.processPath.bind(fs)
    const lstat = fs.lstat.bind(fs)
    const local = (path: string) => path === workspace || path.startsWith(`${workspace}/`)
      ? join(root, path.slice(workspace.length)) : path
    vi.spyOn(fs, 'resolve').mockImplementation((path, options) => resolve(local(path), {
      ...options, ...(options?.cwd === undefined ? {} : { cwd: local(options.cwd) }),
    }))
    vi.spyOn(fs, 'processPath').mockImplementation(target => `${workspace}/${relative(root, processPath(target))}`.replace(/\/$/, ''))
    vi.spyOn(fs, 'lstat').mockImplementation((path, options, signal) => lstat(local(path), {
      ...options, ...(options?.cwd === undefined ? {} : { cwd: local(options.cwd) }),
    }, signal))
    const response = expectOk(await api.workspaceFiles.read(request({ sessionId: session.id, path: 'remote.txt' }), new AbortController().signal))
    expect(response.text).toBe('provider content')
    expect(JSON.stringify(response)).not.toContain(root)
    expect(JSON.stringify(response)).not.toContain(workspace)
    expect(ctx.agents.get(session.id)).toBeUndefined()
    vi.spyOn(fs, 'contains').mockReturnValueOnce(false)
    expect((await api.workspaceFiles.read(request({ sessionId: session.id, path: 'remote.txt' }), new AbortController().signal)).result)
      .toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
  })

  it('lists in-root directory links, reads their descendants and rejects a replaced or cyclic target', async () => {
    const { api, root, session } = await harness({ authority: authority('ro') })
    const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-link-denied-')))
    cleanups.push(() => { rmSync(outside, { recursive: true, force: true }) })
    mkdirSync(join(root, 'inner'))
    writeFileSync(join(root, 'inner', 'value'), 'inside')
    writeFileSync(join(outside, 'value'), 'outside')
    symlinkSync(join(root, 'inner'), join(root, 'alias'), 'junction')
    symlinkSync(root, join(root, 'inner', 'back'), 'junction')
    symlinkSync(outside, join(root, 'outside'), 'junction')
    symlinkSync(join(root, 'inner'), join(outside, 'return'), 'junction')
    const list = async (path: string) =>
      expectOk(await api.workspaceFiles.list(request({ sessionId: session.id, path }))).entries.map(row => row.name)
    expect(await list('.')).toEqual(expect.arrayContaining(['alias', 'inner']))
    expect(await list('.')).not.toContain('outside')
    expect(await list('alias')).toEqual(['value'])
    const stat = (path: string) => api.workspaceFiles.stat(request({ sessionId: session.id, path }))
    expect(expectOk(await stat('inner/back'))).toMatchObject({ path: 'inner/back', type: 'directory' })
    expect((await stat('alias/missing')).result).toMatchObject({ ok: false, error: { code: 'workspace-file/not-found' } })
    expect((await stat('outside/return/value')).result).toMatchObject({ ok: false, error: { code: 'workspace-file/outside-workspace' } })
    const readAlias = () => api.workspaceFiles.read(request({ sessionId: session.id, path: 'alias/value' }), new AbortController().signal)
    expect(expectOk(await readAlias()).text).toBe('inside')
    rmSync(join(root, 'alias'))
    symlinkSync(outside, join(root, 'alias'), 'junction')
    expect((await readAlias()).result).toMatchObject({ ok: false, error: { code: 'workspace-file/outside-workspace' } })
  })

  it('rechecks the canonical Windows path when a directory link loses its target during inspection', async () => {
    const { api, ctx, root, session } = await harness()
    mkdirSync(join(root, 'inner'))
    symlinkSync(join(root, 'inner'), join(root, 'alias'), 'junction')
    vi.spyOn(ctx.fs, 'processPath').mockImplementation(target => posix.join('C:/review', relative(root, target.targetKey)))
    const inspect = vi.spyOn(ctx.fs, 'inspectPath')
      .mockResolvedValueOnce({ kind: 'symlink' })
      .mockResolvedValueOnce({ kind: 'missing' })
    const result = await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'alias' }))
    expect(inspect).toHaveBeenLastCalledWith(expect.anything(), './inner', 'C:/review', expect.any(AbortSignal))
    expect(result.result).toMatchObject({ ok: false, error: { code: 'workspace-file/not-found', details: { path: 'alias' } } })
  })

  it('rejects traversal, absolute paths, and symlinks', async () => {
    const { api, root, session } = await harness()
    writeFileSync(join(root, 'inside.txt'), 'ok')
    const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-workspace-files-outside-')))
    cleanups.push(() => { rmSync(outside, { recursive: true, force: true }) })
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'))
    const traversal = await api.workspaceFiles.stat(request({ sessionId: session.id, path: '../secret.txt' }))
    expect(traversal.result).toMatchObject({ ok: false, error: { code: 'workspace-file/outside-workspace' } })
    const absolute = await api.workspaceFiles.stat(request({ sessionId: session.id, path: join(outside, 'secret.txt') }))
    expect(absolute.result).toMatchObject({ ok: false, error: { code: 'workspace-file/unsupported-address' } })
    expect(JSON.stringify(absolute)).not.toContain(outside)
    const missingName = await api.workspaceFiles.stat(request({ sessionId: session.id, path: './notes:' }))
    expect(missingName.result).toMatchObject({ ok: false, error: { code: 'workspace-file/unsupported-address' } })
    const link = await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'link.txt' }))
    expect(link.result).toMatchObject({ ok: false, error: { code: 'workspace-file/outside-workspace' } })
  })

  it('reports binary files through the text error while byte reads remain available', async () => {
    const { api, root, session } = await harness()
    writeFileSync(join(root, 'data.bin'), Buffer.from([0, 1, 2]))
    const text = await api.workspaceFiles.read(request({ sessionId: session.id, path: 'data.bin' }), new AbortController().signal)
    expect(text.result).toMatchObject({ ok: false, error: { code: 'workspace-file/not-text' } })
    const bytes = await api.workspaceFiles.readBytes(request({ sessionId: session.id, path: 'data.bin' }), new AbortController().signal)
    expect(bytes.result).toMatchObject({ ok: true, value: { bytes: 'AAEC' } })
  })
  it('reads a cold Session header without materializing an Agent or a log body', async () => {
    const { api, ctx, root, session, headers, readHeader } = await harness()
    writeFileSync(join(root, 'cold.txt'), 'cold')
    const coldId = SessionId('cold-session')
    headers.set(coldId, { ...session.header, id: coldId })
    const result = await api.workspaceFiles.stat(request({ sessionId: coldId, path: 'cold.txt' }))
    expect(result.result).toMatchObject({ ok: true, value: { bytes: 4 } })
    expect(readHeader).toHaveBeenCalledWith(coldId, expect.any(AbortSignal))
    expect(ctx.agents.get(coldId)).toBeUndefined()
    expect(ctx.sessions.get(coldId)).toBeUndefined()
    expect((await api.workspaceFiles.stat(request({ sessionId: SessionId('missing'), path: 'cold.txt' }))).result).toMatchObject({ ok: false, error: { code: 'workspace-file/unknown-session' } })
  })

  it.each(['ro', 'rw'] as const)('allows %s project members to read through the same read authorization', async (mode) => {
    const actor = authority(mode)
    const authorize = vi.spyOn(actor, 'authorize')
    const { api, root, session } = await harness({ authority: actor })
    writeFileSync(join(root, 'file'), 'data')
    expect((await api.workspaceFiles.readBytes(request({ sessionId: session.id, path: 'file' }), new AbortController().signal)).result.ok).toBe(true)
    expect(authorize.mock.calls.every(([, action]) => action === 'read')).toBe(true)
    expect(authorize).toHaveBeenCalledTimes(2)
  })

  it('checks Session permission before probing a submitted path and again after I/O', async () => {
    const actor = authority('rw')
    const { api, ctx, root, session } = await harness({ authority: actor })
    writeFileSync(join(root, 'file'), 'data')
    const resolve = vi.spyOn(ctx.fs, 'resolve')
    const authorize = vi.spyOn(actor, 'authorize').mockRejectedValueOnce(new CollaborationError('not-member'))
    expect((await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'file' }))).result).toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
    expect(resolve).not.toHaveBeenCalled()
    const read = ctx.fs.readByteRange.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'readByteRange').mockImplementation(async (...args) => {
      const bytes = await read(...args)
      authorize.mockRejectedValueOnce(new CollaborationError('not-member'))
      return bytes
    })
    const result = await api.workspaceFiles.readBytes(request({ sessionId: session.id, path: 'file' }), new AbortController().signal)
    expect(result.result).toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
    expect(JSON.stringify(result)).not.toContain(Buffer.from('data').toString('base64'))
  })

  it('enforces the composed directory grant listener and unwinds it on plugin disposal', async () => {
    const { api, ctx, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    const inspect = vi.spyOn(ctx.fs, 'inspectPath')
    const plugin = await ctx.plugin((scope) => {
      scope.on('workspace-files/authorize', () => { throw new FsError('private deployment path', 'FS_PERMISSION_DENIED') })
    })
    const denied = await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'file' }))
    expect(denied.result).toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
    expect(JSON.stringify(denied)).not.toContain('private deployment path')
    expect(inspect).not.toHaveBeenCalled()
    await plugin.dispose()
    expect((await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'file' }))).result.ok).toBe(true)
    expect(inspect).toHaveBeenCalledTimes(2)
  })

  it('fails a listing when authorization for a child cannot complete', async () => {
    const { ctx, api, session, root } = await harness()
    mkdirSync(join(root, 'pending'))
    const protect = ctx.on('workspace-files/authorize', (_sessionId, path) => {
      if (path === join(root, 'pending')) throw new Error('directory policy is unavailable')
    })
    try {
      const listing = await api.workspaceFiles.list(request({ sessionId: session.id, path: '.' }))
      expect(listing.result).toMatchObject({ ok: false, error: { code: 'internal' } })
    } finally {
      protect()
    }
  })

  it.each(['denied', 'unavailable'])('rechecks directory link grants before listing a target (%s)', async (result) => {
    const { api, ctx, root, session } = await harness()
    const target = join(root, 'folder', 'private')
    mkdirSync(target, { recursive: true })
    symlinkSync(target, join(root, 'alias'), 'junction')
    let checks = 0
    const stop = ctx.on('workspace-files/authorize', (_sessionId, path) => {
      if (path !== target || ++checks === 1) return
      if (result === 'denied') throw new FsError('grant withdrawn', 'FS_PERMISSION_DENIED')
      throw new Error('authorization unavailable')
    })
    try {
      const listing = await api.workspaceFiles.list(request({ sessionId: session.id, path: '.' }))
      expect(checks).toBe(2)
      if (result === 'denied') expect(expectOk(listing).entries.map(item => item.name)).toEqual(['folder'])
      else expect(listing.result).toMatchObject({ ok: false, error: { code: 'internal' } })
    } finally {
      stop()
    }
  })

  it('omits a child with a more restrictive Workspace rule from the listing', async () => {
    const { api, ctx, root, session } = await harness()
    const hidden = join(root, 'restricted.txt')
    writeFileSync(hidden, 'fixture')
    writeFileSync(join(root, 'shared.txt'), 'fixture')
    const guard = await ctx.plugin((scope) => {
      scope.on('workspace-files/authorize', (_session, path) => {
        if (path === hidden) throw new FsError('Restricted file', 'FS_PERMISSION_DENIED')
      })
    })
    try {
      const listing = expectOk(await api.workspaceFiles.list(request({ sessionId: session.id })))
      expect(listing.entries.map(entry => entry.name)).toEqual(['shared.txt'])
    } finally {
      await guard.dispose()
    }
  })

  it('rejects oversize pages and windows while returning an exact byte boundary', async () => {
    const { api, root, session } = await harness({ maxBytes: 4, maxLines: 2, maxEntries: 1 })
    writeFileSync(join(root, 'file'), '中文\nnext')
    const payload = { sessionId: session.id, path: 'file' }
    const signal = new AbortController().signal
    expect((await api.workspaceFiles.read(request({ ...payload, limit: 1 }), signal)).result).toMatchObject({ ok: false, error: { code: 'workspace-file/too-large' } })
    expect((await api.workspaceFiles.read(request({ ...payload, limit: 3 }), signal)).result).toMatchObject({ ok: false, error: { code: 'workspace-file/too-large' } })
    expect((await api.workspaceFiles.readBytes(request({ ...payload, length: 5 }), signal)).result).toMatchObject({ ok: false, error: { code: 'workspace-file/too-large' } })
    const tail = expectOk(await api.workspaceFiles.readBytes(request({ ...payload, offset: 7, length: 4 }), signal))
    expect(Buffer.from(tail.bytes, 'base64').toString()).toBe('next')
    expect(tail.eof).toBe(true)
    expect((await api.workspaceFiles.list(request({ sessionId: session.id, maxEntries: 2 }))).result.ok).toBe(false)
  })

  it('rejects a stale page token and a version changed while reading', async () => {
    const { api, ctx, root, session } = await harness()
    const payload = { sessionId: session.id, path: 'file' }
    writeFileSync(join(root, 'file'), 'old')
    const metadata = expectOk(await api.workspaceFiles.stat(request(payload)))
    // A same-size rewrite can share the host's mtime tick; a different size
    // changes the version tuple deterministically on every filesystem.
    writeFileSync(join(root, 'file'), 'newer content')
    expect((await api.workspaceFiles.read(request({ ...payload, version: metadata.version }), new AbortController().signal)).result).toMatchObject({ ok: false, error: { code: 'workspace-file/stale-version' } })
    const read = ctx.fs.readByteRange.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'readByteRange').mockImplementation(async (...args) => {
      const bytes = await read(...args)
      writeFileSync(join(root, 'file'), 'changed after read')
      return bytes
    })
    expect((await api.workspaceFiles.readBytes(request(payload), new AbortController().signal)).result).toMatchObject({ ok: false, error: { code: 'workspace-file/stale-version' } })
  })

  it('cancels reads when the principal expires or the caller aborts', async () => {
    const actor = authority('ro')
    const { api, root, session } = await harness({ authority: actor })
    writeFileSync(join(root, 'file'), 'data')
    const payload = { sessionId: session.id, path: 'file' }
    expect((await api.workspaceFiles.readBytes(request(payload), AbortSignal.abort())).result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    Object.assign(actor, { expiresAt: Date.now() - 1 })
    expect((await api.workspaceFiles.readBytes(request(payload), new AbortController().signal)).result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  })


  it('publishes ordered Agent observations with a relative path and stops after release', async () => {
    const { ctx, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    const target = await ctx.fs.resolve('file')
    const frames: unknown[] = []
    const fail = vi.fn()
    const stop = subscribeWorkspaceFileChanges(ctx, {
      authority: undefined,
      signal: new AbortController().signal,
      publish: (frame) => { frames.push(frame) },
      fail,
      validateRoot: async cwd => cwd,
    })
    ctx.emit('fs/observed', target, { kind: 'present', version: await (async () => {
      const info = await ctx.fs.stat(target)
      if (info === undefined) throw new Error('missing test target')
      return info.version
    })() }, { agent: { session } })
    ctx.emit('fs/observed', target, { kind: 'absent' }, { agent: { session } })
    await vi.waitFor(() => { expect(frames).toHaveLength(2) })
    expect(frames.at(-1)).toMatchObject({ type: 'host/workspace-file-changed', sessionId: session.id, path: 'file', present: false })
    expect(JSON.stringify(frames[0])).not.toContain(root)
    await stop()
    ctx.emit('fs/observed', target, { kind: 'present', version: FsVersion('late') }, { agent: { session } })
    await Promise.resolve()
    expect(frames).toHaveLength(2)
    expect(fail).not.toHaveBeenCalled()
  })

  it('skips unreadable sessions and ends the changes stream on policy failure or queue overflow', async () => {
    const { ctx, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    const target = await ctx.fs.resolve('file')
    const actor = authority('ro')
    actor.readableSessionIds = async () => new Set()
    const skipped: unknown[] = []
    const stop = subscribeWorkspaceFileChanges(ctx, {
      authority: actor, signal: new AbortController().signal,
      publish: (frame) => { skipped.push(frame) }, fail: vi.fn(), validateRoot: async cwd => cwd,
    })
    ctx.emit('fs/observed', target, { kind: 'present', version: FsVersion('v1') }, { agent: { session } })
    await Promise.resolve()
    expect(skipped).toHaveLength(0)
    await stop()

    const allowed = authority('ro')
    const authorized = vi.spyOn(allowed, 'authorize')
    const allowedFrames: unknown[] = []
    const allowedStop = subscribeWorkspaceFileChanges(ctx, {
      authority: allowed, signal: new AbortController().signal,
      publish: (frame) => { allowedFrames.push(frame) }, fail: vi.fn(), validateRoot: async cwd => cwd,
    })
    ctx.emit('fs/observed', target, { kind: 'present', version: FsVersion('allowed') }, { agent: { session } })
    await vi.waitFor(() => { expect(allowedFrames).toHaveLength(1) })
    expect(authorized).toHaveBeenCalledWith(session.id, 'read')
    await allowedStop()

    const denied = authority('ro')
    denied.authorize = async () => { throw new CollaborationError('not-member') }
    const failed = vi.fn()
    const end = subscribeWorkspaceFileChanges(ctx, {
      authority: denied, signal: new AbortController().signal,
      publish: () => {}, fail: failed, validateRoot: async cwd => cwd,
    })
    ctx.emit('fs/observed', target, { kind: 'present', version: FsVersion('v1') }, { agent: { session } })
    await vi.waitFor(() => { expect(failed).toHaveBeenCalled() })
    await end()

    const overflow = vi.fn()
    const bounded = subscribeWorkspaceFileChanges(ctx, {
      authority: undefined, signal: new AbortController().signal,
      publish: () => {}, fail: overflow, validateRoot: async cwd => cwd,
    })
    ctx.emit('fs/observed', { targetKey: 'x'.repeat(9000), displayPath: root } as never, { kind: 'absent' }, { agent: { session } })
    expect(overflow).toHaveBeenCalled()
    await bounded()
  })


  it('reads nested paths and rejects missing, symlinked, and wrong-kind paths', async () => {
    const { api, ctx, root, session } = await harness()
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src', 'file'), 'last line')
    symlinkSync(join(root, 'src', 'file'), join(root, 'alias'))
    const payload = { sessionId: session.id }
    const signal = new AbortController().signal
    expectOk(await api.workspaceFiles.list(request({ ...payload, path: 'src' })))
    expect(expectOk(await api.workspaceFiles.read(request({ ...payload, path: 'src/file' }), signal)).text).toBe('last line')
    expect((await api.workspaceFiles.stat(request({ ...payload, path: 'missing' }))).result).toMatchObject({ ok: false, error: { code: 'workspace-file/not-found' } })
    expect((await api.workspaceFiles.stat(request({ ...payload, path: 'alias' }))).result).toMatchObject({ ok: false, error: { code: 'workspace-file/outside-workspace' } })
    expect((await api.workspaceFiles.stat(request({ ...payload, path: 'src/file/child' }))).result.ok).toBe(false)
    expect((await api.workspaceFiles.list(request({ ...payload, path: 'src/file' }))).result).toMatchObject({ ok: false, error: { code: 'workspace-file/not-directory' } })
    const originalLstat = ctx.fs.lstat.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (path, ...args) =>
      path === 'src/file' ? { type: 'file', version: FsVersion('race') } : originalLstat(path, ...args))
    const originalResolve = ctx.fs.resolve.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'resolve').mockImplementation(async (path, options) =>
      path === 'src/file/child' ? originalResolve('src/file', options) : originalResolve(path, options))
    expect((await api.workspaceFiles.stat(request({ ...payload, path: 'src/file/child' }))).result).toMatchObject({ ok: false, error: { code: 'workspace-file/not-directory' } })
    const readText = api.workspaceFiles.read.bind(api.workspaceFiles)
    const readBytes = api.workspaceFiles.readBytes.bind(api.workspaceFiles)
    for (const method of [readText, readBytes]) {
      expect((await method(request({ ...payload, path: 'src' }), signal)).result).toMatchObject({ ok: false, error: { code: 'workspace-file/not-regular-file' } })
    }
  })

  it('rejects invalid direct-call page coordinates and byte versions', async () => {
    const { api, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    const payload = { sessionId: session.id, path: 'file' }
    const signal = new AbortController().signal
    expect((await api.workspaceFiles.read(request({ ...payload, offset: 0 }), signal)).result).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect((await api.workspaceFiles.readBytes(request({ ...payload, offset: -1 }), signal)).result).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect((await api.workspaceFiles.readBytes(request({ ...payload, version: 'stale' }), signal)).result).toMatchObject({ ok: false, error: { code: 'workspace-file/stale-version' } })
  })

  it.each([
    ['FS_NOT_FOUND', 'workspace-file/not-found'], ['FS_NOT_DIRECTORY', 'workspace-file/not-directory'],
    ['FS_NOT_REGULAR_FILE', 'workspace-file/not-regular-file'], ['FS_TOO_LARGE', 'workspace-file/too-large'],
    ['FS_STALE_VERSION', 'workspace-file/stale-version'], ['FS_ABORTED', 'cancelled'],
    ['FS_SANDBOX_DENIED', 'collaboration-forbidden'], ['FS_IO_ERROR', 'internal'],
  ] as const)('maps %s without returning provider diagnostics', async (code, expected) => {
    const { api, ctx, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    vi.spyOn(ctx.fs, 'stat').mockRejectedValueOnce(new FsError('/host/private/diagnostic', code))
    const result = await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'file' }))
    expect(result.result).toMatchObject({ ok: false, error: { code: expected } })
    expect(JSON.stringify(result)).not.toContain('/host/private')
  })

  it('keeps directory metadata bounded and skips invalid provider children', async () => {
    const { api, ctx, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    symlinkSync(join(root, 'file'), join(root, 'alias'))
    const original = ctx.fs.listDir.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'listDir').mockImplementationOnce(async (...args) => {
      const children = await original(...args)
      return [...children, { ...children[0]!, name: '../invalid' }]
    })
    const listed = expectOk(await api.workspaceFiles.list(request({ sessionId: session.id })))
    expect(listed.entries.map(entry => entry.name)).toEqual(['file'])
  })

  it('supports provider metadata without byte size and contains generic I/O failures', async () => {
    const { api, ctx, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'abc')
    const stat = ctx.fs.stat.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'stat').mockImplementation(async (...args) => {
      const info = await stat(...args)
      if (info === undefined || info.type !== 'file') return info
      return { type: 'file', version: info.version }
    })
    const payload = { sessionId: session.id, path: 'file' }
    expect(expectOk(await api.workspaceFiles.stat(request(payload))).bytes).toBeUndefined()
    const window = expectOk(await api.workspaceFiles.readBytes(request({ ...payload, length: 4 }), new AbortController().signal))
    expect(window.eof).toBe(true)
    vi.spyOn(ctx.fs, 'resolve').mockRejectedValueOnce(new Error('private-path'))
    expect((await api.workspaceFiles.stat(request(payload))).result).toMatchObject({ ok: false, error: { code: 'internal' } })
  })


  it('returns directory metadata and rejects a special provider type', async () => {
    const { api, ctx, root, session } = await harness()
    mkdirSync(join(root, 'dir'))
    const directory = expectOk(await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'dir' })))
    expect(directory).toEqual({ path: 'dir', type: 'directory', version: directory.version })
    writeFileSync(join(root, 'other'), 'placeholder')
    const original = ctx.fs.stat.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'stat').mockImplementationOnce(async (...args) => {
      const info = await original(...args)
      return info === undefined ? undefined : { ...info, type: 'other' }
    })
    expect((await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'other' }))).result).toMatchObject({ ok: false, error: { code: 'workspace-file/not-regular-file' } })
  })

  it('returns an authorization error before filesystem access', async () => {
    const blocked = authority('ro')
    blocked.authorize = async () => { throw new CollaborationError('not-member') }
    const { api, ctx, root, session } = await harness({ authority: blocked })
    writeFileSync(join(root, 'file'), 'data')
    const resolve = vi.spyOn(ctx.fs, 'resolve')
    const response = await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'file' }))
    expect(response.result).toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('reports absent and malformed event actors without opening a stream', async () => {
    const { ctx, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    const target = await ctx.fs.resolve('file')
    const published: unknown[] = []
    const stop = subscribeWorkspaceFileChanges(ctx, {
      authority: undefined, signal: new AbortController().signal,
      publish: (frame) => { published.push(frame) }, fail: () => {}, validateRoot: async cwd => cwd,
    })
    ctx.emit('fs/observed', target, { kind: 'absent' }, undefined)
    ctx.emit('fs/observed', target, { kind: 'absent' }, {})
    const other = ctx.sessions.create(SessionId('no-cwd'))
    ctx.emit('fs/observed', target, { kind: 'absent' }, { agent: { session: other } })
    await Promise.resolve()
    expect(published).toHaveLength(0)
    await stop()
    void session
  })

  it('fails closed when no filesystem provider is composed', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('no-fs'), { meta: { cwd: '/tmp' } })
    const api = createWorkspaceFilesApi(ctx, {
      maxBytes: undefined, maxLines: undefined, maxEntries: undefined,
      authorize: async () => ({ authority: undefined }),
      validateRoot: async (cwd: string) => cwd,
      principalSignal: (signal: AbortSignal) => signal,
    })
    const response = await api.stat(request({ sessionId: session.id, path: 'file' }))
    expect(response.result).toMatchObject({ ok: false, error: { code: 'internal' } })
    const failed = vi.fn()
    const stop = subscribeWorkspaceFileChanges(ctx, {
      authority: undefined, signal: new AbortController().signal,
      publish: () => {}, fail: failed, validateRoot: async cwd => cwd,
    })
    ctx.emit('fs/observed', { targetKey: '/tmp/no-fs', displayPath: '/tmp/no-fs' } as never,
      { kind: 'absent' }, { agent: { session } })
    await stop()
    expect(failed).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('rejects invalid construction limits instead of silently clamping them', async () => {
    const { ctx } = await harness()
    const options = {
      maxBytes: 0, maxLines: undefined, maxEntries: undefined,
      authorize: async () => ({ authority: undefined }),
      validateRoot: async (cwd: string) => cwd,
      principalSignal: (signal: AbortSignal) => signal,
    }
    expect(() => createWorkspaceFilesApi(ctx, options)).toThrow('maxBytes')
    expect(() => createWorkspaceFilesApi(ctx, { ...options, maxBytes: Number.MAX_SAFE_INTEGER })).toThrow('maxBytes')
  })

  it('rejects an aborted or failing change publication without leaking a raw error', async () => {
    const { ctx, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    const target = await ctx.fs.resolve('file')
    const controller = new AbortController()
    const fail = vi.fn()
    const stop = subscribeWorkspaceFileChanges(ctx, {
      authority: undefined, signal: controller.signal, publish: () => { throw new Error('/private/host') }, fail, validateRoot: async cwd => cwd,
    })
    ctx.emit('fs/observed', target, { kind: 'present', version: FsVersion('v1') }, { agent: { session } })
    await vi.waitFor(() => { expect(fail).toHaveBeenCalled() })
    expect(JSON.stringify(fail.mock.calls)).not.toContain('/private/host')
    controller.abort()
    await stop()
  })


  it('handles path races, unusual child metadata, and NUL content', async () => {
    const { api, ctx, root, session } = await harness()
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src', 'file'), 'data')
    writeFileSync(join(root, 'nul'), `${'x'.repeat(9000)}\0tail`)
    const originalResolve = ctx.fs.resolve.bind(ctx.fs)
    const outside = await ctx.fs.resolve('/tmp')
    vi.spyOn(ctx.fs, 'listDir').mockResolvedValueOnce([{
      name: 'outside', type: 'file', target: outside, version: FsVersion('outside'), size: 5,
    }])
    expect(expectOk(await api.workspaceFiles.list(request({ sessionId: session.id }))).entries).toEqual([])
    vi.spyOn(ctx.fs, 'listDir').mockResolvedValueOnce([{
      name: 'file', type: 'file', target: await ctx.fs.resolve('src/file'), version: FsVersion('file'),
    }])
    const lstat = ctx.fs.lstat.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (path, ...args) =>
      path === 'src/file' ? { type: 'file', version: FsVersion('file') } : lstat(path, ...args))
    expect(expectOk(await api.workspaceFiles.list(request({ sessionId: session.id, path: 'src' }))).entries[0]?.bytes).toBeUndefined()
    const hidden = await api.workspaceFiles.read(request({ sessionId: session.id, path: 'nul' }), new AbortController().signal)
    expect(hidden.result).toMatchObject({ ok: false, error: { code: 'workspace-file/not-text' } })
    vi.spyOn(ctx.fs, 'resolve').mockImplementationOnce(async (...args) => originalResolve(...args))
    vi.spyOn(ctx.fs, 'stat').mockResolvedValueOnce(undefined)
    expect((await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'src/file' }))).result).toMatchObject({ ok: false, error: { code: 'workspace-file/not-found' } })
    const nested = await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'src/file/child' }))
    expect(nested.result.ok).toBe(false)
  })

  it('filters changes outside the root, selects Windows relative paths, and skips an empty relative path', async () => {
    const { ctx, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    const inside = await ctx.fs.resolve('file')
    const outside = await ctx.fs.resolve('/tmp')
    const frames: unknown[] = []
    const stop = subscribeWorkspaceFileChanges(ctx, {
      authority: undefined, signal: new AbortController().signal,
      publish: (frame) => { frames.push(frame) }, fail: vi.fn(), validateRoot: async cwd => cwd,
    })
    const contains = vi.spyOn(ctx.fs, 'contains')
    ctx.emit('fs/observed', outside, { kind: 'absent' }, { agent: { session } })
    await vi.waitFor(() => { expect(contains).toHaveBeenCalledWith(expect.anything(), outside) })
    expect(frames).toHaveLength(0)
    const processPath = vi.spyOn(ctx.fs, 'processPath').mockImplementation(target =>
      target.targetKey === inside.targetKey ? 'C:\\workspace\\file' : 'C:\\workspace')
    contains.mockReturnValue(true)
    ctx.emit('fs/observed', inside, { kind: 'absent' }, { agent: { session } })
    await vi.waitFor(() => { expect(frames).toHaveLength(1) })
    expect(frames[0]).toMatchObject({ path: 'file', present: false })
    processPath.mockClear().mockImplementation(() => 'C:\\workspace')
    ctx.emit('fs/observed', inside, { kind: 'present', version: FsVersion('same') }, { agent: { session } })
    await vi.waitFor(() => { expect(processPath).toHaveBeenCalledWith(inside) })
    expect(frames).toHaveLength(1)
    processPath.mockClear().mockImplementation(target =>
      target.targetKey === inside.targetKey ? 'C:\\workspace\\..\\escape' : 'C:\\workspace')
    ctx.emit('fs/observed', inside, { kind: 'present', version: FsVersion('escape') }, { agent: { session } })
    await vi.waitFor(() => { expect(processPath).toHaveBeenCalledWith(inside) })
    expect(frames).toHaveLength(1)
    await stop()
  })

  it('does not report a canceled change operation and bounds pending observations', async () => {
    const { ctx, root, session } = await harness()
    const controller = new AbortController()
    let rejectRoot!: (error: unknown) => void
    const failed = vi.fn()
    const stop = subscribeWorkspaceFileChanges(ctx, {
      authority: undefined, signal: controller.signal,
      publish: () => {}, fail: failed,
      validateRoot: async () => new Promise<string>((_resolve, reject) => { rejectRoot = reject }),
    })
    const target = { targetKey: 'queued', displayPath: root } as never
    ctx.emit('fs/observed', target, { kind: 'absent' }, { agent: { session } })
    controller.abort()
    rejectRoot(new Error('canceled'))
    await Promise.resolve()
    expect(failed).not.toHaveBeenCalled()
    await stop()

    const overflow = vi.fn()
    const bounded = subscribeWorkspaceFileChanges(ctx, {
      authority: undefined, signal: new AbortController().signal,
      publish: () => {}, fail: overflow, validateRoot: async cwd => cwd,
    })
    ctx.emit('fs/observed', { targetKey: 'x'.repeat(9000), displayPath: root } as never,
      { kind: 'absent' }, { agent: { session } })
    expect(overflow).toHaveBeenCalledWith(expect.any(Error))
    await bounded()
  })

  it('reports a file deleted between metadata and content probes', async () => {
    const { api, ctx, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    const payload = { sessionId: session.id, path: 'file' }
    const signal = new AbortController().signal
    expect((await api.workspaceFiles.stat(request(payload))).result.ok).toBe(true)
    const read = ctx.fs.readByteRange.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'readByteRange').mockImplementation(async (...args) => {
      rmSync(join(root, 'file'))
      return read(...args)
    })
    const result = await api.workspaceFiles.readBytes(request(payload), signal)
    expect(result.result).toMatchObject({ ok: false, error: { code: 'workspace-file/not-found' } })
  })

  it('pages a file larger than the byte limit without materializing it whole', async () => {
    const { api, root, session } = await harness({ maxBytes: 65_536, maxLines: 10_000 })
    writeFileSync(join(root, 'large.log'), 'x'.repeat(200_000))
    const payload = { sessionId: session.id, path: 'large.log' }
    const signal = new AbortController().signal
    const first = expectOk(await api.workspaceFiles.readBytes(request({ ...payload, length: 65_536 }), signal))
    expect(Buffer.from(first.bytes, 'base64')).toHaveLength(65_536)
    expect(first.eof).toBe(false)
    const second = expectOk(await api.workspaceFiles.readBytes(
      request({ ...payload, offset: 65_536, length: 65_536, version: first.version }), signal))
    expect(second.eof).toBe(false)
    const tail = expectOk(await api.workspaceFiles.readBytes(request({ ...payload, offset: 131_072, version: first.version }), signal))
    expect(Buffer.from(tail.bytes, 'base64')).toHaveLength(65_536)
    expect(tail.eof).toBe(false)
    const last = expectOk(await api.workspaceFiles.readBytes(request({ ...payload, offset: 196_608, version: first.version }), signal))
    expect(Buffer.from(last.bytes, 'base64')).toHaveLength(200_000 - 196_608)
    expect(last.eof).toBe(true)
    expect((await api.workspaceFiles.readBytes(request({ ...payload, length: 65_537 }), signal)).result)
      .toMatchObject({ ok: false, error: { code: 'workspace-file/too-large' } })
  })

  it('keeps the version token stable for an unchanged file across list and stat', async () => {
    const { api, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    const listed = expectOk(await api.workspaceFiles.list(request({ sessionId: session.id })))
    const entry = listed.entries.find(item => item.path === 'file')
    expect(entry?.version).toBeDefined()
    const first = expectOk(await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'file' })))
    const second = expectOk(await api.workspaceFiles.stat(request({ sessionId: session.id, path: 'file' })))
    expect(first.version).toBe(entry?.version)
    expect(second.version).toBe(first.version)
  })

  it('confines project-scope reads to the deployment root and exempts personal principals', async () => {
    const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-workspace-files-external-')))
    cleanups.push(() => { rmSync(outside, { recursive: true, force: true }) })
    writeFileSync(join(outside, 'secret.txt'), 'secret')

    const { api: projectApi, ctx: projectCtx } = await harness({ authority: authority('rw') })
    const foreign = projectCtx.sessions.create(SessionId('foreign-workspace'), { meta: { cwd: outside } })
    const resolve = vi.spyOn(projectCtx.fs, 'resolve')
    const denied = await projectApi.workspaceFiles.stat(request({ sessionId: foreign.id, path: 'secret.txt' }))
    expect(denied.result).toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
    expect(JSON.stringify(denied)).not.toContain(outside)
    expect(resolve).not.toHaveBeenCalled()

    const personalActor = authority('rw')
    Object.assign(personalActor.participant, { scope: { kind: 'personal' } })
    const { api: personalApi, ctx: personalCtx } = await harness({ authority: personalActor })
    const external = personalCtx.sessions.create(SessionId('personal-workspace'), { meta: { cwd: outside } })
    expect((await personalApi.workspaceFiles.stat(request({ sessionId: external.id, path: 'secret.txt' }))).result)
      .toMatchObject({ ok: true, value: { bytes: 6 } })
  })

  it('binds each request to the addressed session workspace', async () => {
    const { api, ctx, root, session } = await harness()
    const otherRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-workspace-files-other-')))
    cleanups.push(() => { rmSync(otherRoot, { recursive: true, force: true }) })
    writeFileSync(join(root, 'a.txt'), 'a')
    writeFileSync(join(otherRoot, 'b.txt'), 'b')
    const other = ctx.sessions.create(SessionId('other-workspace'), { meta: { cwd: otherRoot } })
    const first = expectOk(await api.workspaceFiles.list(request({ sessionId: session.id })))
    expect(first.entries.map(entry => entry.path)).toEqual(['a.txt'])
    const second = expectOk(await api.workspaceFiles.list(request({ sessionId: other.id })))
    expect(second.entries.map(entry => entry.path)).toEqual(['b.txt'])
  })

  it('exposes bounded reads and authorized conversion without file mutations', async () => {
    const { api } = await harness()
    expect(Object.keys(api.workspaceFiles).sort()).toEqual(['list', 'read', 'readBytes', 'renderOffice', 'stat'])
  })

  it('skips observations for a session detached before its batch drains', async () => {
    const { ctx, root } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    const target = await ctx.fs.resolve('file')
    const detached = ctx.sessions.prepare(SessionId('detached-workspace'), { meta: { cwd: root } })
    const detach = ctx.sessions.enter(detached)
    ctx.sessions.announce(detached)
    const live = ctx.sessions.create(SessionId('live-workspace'), { meta: { cwd: root } })
    let releaseRoot!: () => void
    const gate = new Promise<void>((resolve) => { releaseRoot = resolve })
    let rootCalls = 0
    const frames: unknown[] = []
    const stop = subscribeWorkspaceFileChanges(ctx, {
      authority: undefined, signal: new AbortController().signal,
      publish: (frame) => { frames.push(frame) }, fail: vi.fn(),
      validateRoot: async (cwd) => { rootCalls += 1; if (rootCalls === 1) await gate; return cwd },
    })
    ctx.emit('fs/observed', target, { kind: 'absent' }, { agent: { session: live } })
    await vi.waitFor(() => { expect(rootCalls).toBe(1) })
    ctx.emit('fs/observed', target, { kind: 'present', version: FsVersion('late') }, { agent: { session: detached } })
    const detaching = detach()
    releaseRoot()
    await detaching
    await vi.waitFor(() => { expect(frames).toHaveLength(1) })
    expect(frames[0]).toMatchObject({ type: 'host/workspace-file-changed', sessionId: live.id })
    await stop()
  })

  it('drops frames for access revoked on a peer Gateway instance before the batch drains', async () => {
    const { ctx, root, session } = await harness()
    writeFileSync(join(root, 'file'), 'data')
    const target = await ctx.fs.resolve('file')
    // Two Host streams backed by one committed ACL row: a revoke committed
    // through either instance is re-read at drain time, so the peer stream
    // converges within the coalesced batch without an invalidation bus.
    const marker = ctx.sessions.create(SessionId('observations-after-change'), { meta: { cwd: root } })
    const granted = new Set<SessionId>([session.id, marker.id])
    const actorFor = (): CollaborationAuthority => ({
      ...authority('ro'),
      readableSessionIds: async ids => new Set(ids.filter(id => granted.has(id))),
    })
    const publishedA: unknown[] = []
    const publishedB: unknown[] = []
    const signal = new AbortController().signal
    const stopA = subscribeWorkspaceFileChanges(ctx, {
      authority: actorFor(), signal,
      publish: (frame) => { publishedA.push(frame) }, fail: vi.fn(),
      validateRoot: async cwd => cwd,
    })
    const stopB = subscribeWorkspaceFileChanges(ctx, {
      authority: actorFor(), signal,
      publish: (frame) => { publishedB.push(frame) }, fail: vi.fn(),
      validateRoot: async cwd => cwd,
    })
    try {
      ctx.emit('fs/observed', target, { kind: 'present', version: FsVersion('v1') }, { agent: { session } })
      await vi.waitFor(() => {
        expect(publishedA).toHaveLength(1)
        expect(publishedB).toHaveLength(1)
      })
      granted.delete(session.id)
      ctx.emit('fs/observed', target, { kind: 'present', version: FsVersion('v2') }, { agent: { session } })
      // The other Session uses a distinct coalescing key. Its frame follows the preceding observation on both streams.
      ctx.emit('fs/observed', target, { kind: 'absent' }, { agent: { session: marker } })
      await vi.waitFor(() => {
        for (const frames of [publishedA, publishedB]) expect(frames.at(-1)).toMatchObject({ sessionId: marker.id })
      })
      for (const frames of [publishedA, publishedB]) {
        expect(frames).toMatchObject([{ sessionId: session.id, present: true }, { sessionId: marker.id, present: false }])
      }
    } finally {
      await Promise.all([stopA(), stopB()])
    }
  })

})

describe('workspaceChanges RPC', () => {
  function recorder(root: string) {
    const summary = { turn: 1, cwd: root, files: [{ path: 'removed.txt', display: 'removed.txt', added: 0, deleted: 1 }],
      total: 1, added: 0, deleted: 1, snapshot: { before: 'private-before', after: 'private-after' } }
    const diff = { kind: 'text' as const, path: 'removed.txt', display: 'removed.txt', before: true, after: false,
      coarse: false, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 0, lines: ['-historical content'] }] }
    return { summary, diff, service: { summary: vi.fn(() => summary), diff: vi.fn(async () => diff) } }
  }

  it('serves deleted-file snapshots without reading current contents or creating an Agent', async () => {
    const { api, ctx, root, session } = await harness()
    const recorded = recorder(root)
    ctx.provide('workspaceChanges', recorded.service)
    const read = vi.spyOn(ctx.fs, 'readText')
    const payload = { sessionId: session.id, seq: 3 }
    const summary = expectOk(await api.workspaceChanges.summary(request(payload)))
    expect(summary).toEqual({ turn: 1, files: recorded.summary.files, total: 1, added: 0, deleted: 1 })
    expect(JSON.stringify(summary)).not.toContain(root)
    expect(JSON.stringify(summary)).not.toContain('private-before')
    expect(expectOk(await api.workspaceChanges.diff(request({ ...payload, index: 0 })))).toEqual(recorded.diff)
    expect(read).not.toHaveBeenCalled()
    expect(ctx.agents.get(session.id)).toBeUndefined()
  })

  it('reads a cold Session snapshot and rejects a mismatched workspace without activating an Agent', async () => {
    const { api, ctx, root, session, headers, readHeader } = await harness()
    const coldId = SessionId('cold-review')
    headers.set(coldId, { ...session.header, id: coldId })
    const recorded = recorder(root)
    ctx.provide('workspaceChanges', recorded.service)
    const payload = { sessionId: coldId, seq: 3 }
    expect(expectOk(await api.workspaceChanges.summary(request(payload)))).toMatchObject({ total: 1 })
    expect(readHeader).toHaveBeenCalledWith(coldId, expect.any(AbortSignal))
    expect(ctx.sessions.get(coldId)).toBeUndefined()
    expect(ctx.agents.get(coldId)).toBeUndefined()
    recorded.summary.cwd = join(root, 'different-workspace')
    expect((await api.workspaceChanges.diff(request({ ...payload, index: 0 }))).result)
      .toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
    expect(recorded.service.diff).not.toHaveBeenCalled()
  })

  it('reports a missing comparison and refuses snapshot access when the filesystem provider is removed', async () => {
    const { api, ctx, root, session, filesystem } = await harness()
    const recorded = recorder(root)
    const diff = vi.fn(async () => undefined)
    ctx.provide('workspaceChanges', { summary: recorded.service.summary, diff })
    const payload = { sessionId: session.id, seq: 3, index: 0 }
    expect(expectOk(await api.workspaceChanges.diff(request(payload)))).toBeNull()
    await filesystem.dispose()
    expect((await api.workspaceChanges.diff(request(payload))).result).toMatchObject({ ok: false, error: { code: 'internal' } })
    expect(diff).toHaveBeenCalledOnce()
  })

  it('authorizes before probing a snapshot and denies a project snapshot outside its allowed root', async () => {
    const actor = authority('ro')
    const { api, ctx, root, session } = await harness({ authority: actor })
    const recorded = recorder(root)
    ctx.provide('workspaceChanges', recorded.service)
    const payload = { sessionId: session.id, seq: 3 }
    vi.spyOn(actor, 'authorize').mockRejectedValueOnce(new CollaborationError('not-member'))
    expect((await api.workspaceChanges.summary(request(payload))).result).toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
    expect(recorded.service.summary).not.toHaveBeenCalled()
    recorded.summary.files[0]!.path = '../private.txt'
    expect((await api.workspaceChanges.diff(request({ ...payload, index: 0 }))).result).toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
    expect(recorded.service.diff).not.toHaveBeenCalled()
  })

  it('rechecks principal and file authorization before returning historical bytes', async () => {
    const actor = authority('ro')
    const { api, ctx, root, session } = await harness({ authority: actor })
    const recorded = recorder(root)
    ctx.provide('workspaceChanges', recorded.service)
    const authorize = vi.spyOn(actor, 'authorize')
    recorded.service.diff.mockImplementationOnce(async () => {
      authorize.mockRejectedValueOnce(new CollaborationError('not-member'))
      return recorded.diff
    })
    const payload = { sessionId: session.id, seq: 3, index: 0 }
    expect((await api.workspaceChanges.diff(request(payload))).result).toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
    let revoked = false
    ctx.on('workspace-files/authorize', () => { if (revoked) throw new CollaborationError('forbidden') })
    recorded.service.diff.mockImplementationOnce(async () => { revoked = true; return recorded.diff })
    expect((await api.workspaceChanges.diff(request(payload))).result).toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
  })

  it('does not expose replaced providers, cancelled reads, or provider diagnostics', async () => {
    const { api, ctx, root, session } = await harness()
    const recorded = recorder(root)
    let available = true
    let removeProvider = ctx.provide('workspaceChanges', { summary: () => available ? recorded.summary : undefined, diff: recorded.service.diff })
    const payload = { sessionId: session.id, seq: 3, index: 0 }
    recorded.service.diff.mockImplementationOnce(async () => {
      available = false
      removeProvider()
      removeProvider = ctx.provide('workspaceChanges', { summary: () => available ? recorded.summary : undefined, diff: recorded.service.diff })
      return recorded.diff
    })
    expect(expectOk(await api.workspaceChanges.diff(request(payload)))).toBeNull()
    expect(expectOk(await api.workspaceChanges.summary(request(payload)))).toBeNull()
    available = true
    expect((await api.workspaceChanges.diff(request(payload), AbortSignal.abort())).result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    recorded.service.diff.mockRejectedValueOnce(new Error('private path and credential'))
    const failed = await api.workspaceChanges.diff(request(payload))
    expect(failed.result).toMatchObject({ ok: false, error: { code: 'internal' } })
    expect(JSON.stringify(failed)).not.toContain('credential')
  })
})

describe('SSH-bound session file reads', () => {
  type AgentResolver = (ctx: Context, sessionId: SessionId) => Promise<{ agent: Agent } | { error: RpcError }>

  /** Minimal runtime for the SSH branch: bound session, host fs spy-able, injectable agent lookup. */
  async function sshHarness(agent?: AgentResolver) {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-workspace-ssh-')))
    cleanups.push(() => { rmSync(root, { recursive: true, force: true }) })
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(LocalFileSystem, { cwd: root })
    const api = createWorkspaceFilesApi(ctx, {
      maxBytes: undefined, maxLines: undefined, maxEntries: undefined,
      authorize: () => Promise.resolve({ authority: undefined }),
      validateRoot: cwd => Promise.resolve(cwd),
      principalSignal: signal => signal,
      ...(agent === undefined ? {} : { agent: (sessionId: SessionId) => agent(ctx, sessionId) }),
    })
    const session = ctx.sessions.create(SessionId('ssh-bound'), { meta: { cwd: root, sshTarget: 41 } })
    writeFileSync(join(root, 'same-name.txt'), 'LOCAL_HOST_BYTES')
    return { api, ctx, root, session }
  }

  /** Realm filesystem stand-in: real targets in realm coordinates, `inside` controls the containment verdict. */
  function realmFs(inside = true): Pick<FileSystem,
    'resolve' | 'contains' | 'processPath' | 'lstat' | 'stat' | 'inspectPath' | 'readByteRange' | 'streamText' | 'listDir'> {
    const target = (path: string): FsTarget => ({ targetKey: path, displayPath: path }) as FsTarget
    return {
      resolve: async (path: string) => target(posix.normalize(path)),
      contains: () => inside,
      processPath: (file: FsTarget) => file.targetKey === '.' ? '/realm' : `/realm/${file.targetKey}`,
      lstat: async () => ({ type: 'file', version: FsVersion('realm-v1'), size: 4 }),
      stat: async () => ({ type: 'file', version: FsVersion('realm-v1'), size: 4 }),
      inspectPath: async () => ({ kind: 'found', info: { type: 'file', version: FsVersion('realm-v1'), size: 4 } }),
      readByteRange: async () => new Uint8Array([1, 2, 3, 4]),
      streamText: async () => (async function* () { yield 'realm content\n' })(),
      listDir: async () => [],
    }
  }

  /** Minimal runtime for the SSH-bound workspace-changes branch, mirroring `sshHarness`. */
  async function changesHarness(agent?: (sessionId: SessionId) => Promise<{ agent: Agent } | { error: RpcError }>) {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-workspace-ssh-changes-')))
    cleanups.push(() => { rmSync(root, { recursive: true, force: true }) })
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(LocalFileSystem, { cwd: root })
    const diff = { kind: 'text' as const, path: 'gone.txt', display: 'gone.txt', before: true, after: false, coarse: false, hunks: [] }
    ctx.provide('workspaceChanges', {
      summary: () => ({ turn: 1, cwd: root, files: [{ path: 'gone.txt', display: 'gone.txt', added: 0, deleted: 1 }], total: 1, added: 0, deleted: 1 }),
      diff: vi.fn(async () => diff),
    })
    const api = createWorkspaceChangesApi(ctx, {
      authorize: () => Promise.resolve({ authority: undefined }),
      validateRoot: cwd => Promise.resolve(cwd),
      principalSignal: signal => signal,
      ...(agent === undefined ? {} : { agent }),
    })
    const session = ctx.sessions.create(SessionId('ssh-changes'), { meta: { cwd: root, sshTarget: 41 } })
    return { api, ctx, root, session }
  }

  it('reads remote workspace bytes only through the mounted realm filesystem', async () => {
    const realm = realmFs()
    realmFsFor.mockReturnValue(realm as never)
    const agentCtx = new Context()
    cleanups.push(() => agentCtx.fiber.dispose())
    const { api, ctx, root, session } = await sshHarness(() => Promise.resolve({ agent: { ctx: agentCtx } as unknown as Agent }))
    const resolve = vi.spyOn(ctx.fs, 'resolve')
    const steps: string[] = []
    const inspectPath = realm.inspectPath.bind(realm)
    const readByteRange = realm.readByteRange.bind(realm)
    vi.spyOn(realm, 'inspectPath').mockImplementation((...args) => {
      steps.push('inspect')
      return inspectPath(...args)
    })
    const read = vi.spyOn(realm, 'readByteRange').mockImplementation((...args) => {
      steps.push('read')
      return readByteRange(...args)
    })
    const authorize = vi.fn(() => { steps.push('authorize') })
    ctx.on('workspace-files/authorize', authorize)

    const result = await api.readMedia({
      sessionId: session.id, path: join(root, 'same-name.txt'), head: false, maxBytes: 8,
    }, new AbortController().signal)

    expect(result).toEqual({ ok: true, value: { path: 'same-name.txt', size: 4, bytes: new Uint8Array([1, 2, 3, 4]) } })
    expect(resolve).not.toHaveBeenCalled()
    expect(authorize.mock.calls).toEqual([[session.id, '/realm/same-name.txt'], [session.id, '/realm/same-name.txt']])
    expect(read).toHaveBeenCalledOnce()
    expect(read).toHaveBeenCalledWith(expect.anything(), { offset: 0, length: 4, expectedVersion: FsVersion('realm-v1') }, expect.any(AbortSignal))
    expect(steps).toEqual(['authorize', 'inspect', 'read', 'authorize', 'inspect'])
  })

  it('keeps the wire code when realm admission throws a remote refusal', async () => {
    const denied = new RemoteError('ssh/forbidden' as never, 'SSH targets require current user qualification and project sharing.', {} as never)
    const { api, ctx, session } = await sshHarness(() => Promise.reject(denied))
    const resolve = vi.spyOn(ctx.fs, 'resolve')

    const result = await api.read(request({ sessionId: session.id, path: 'same-name.txt' }), new AbortController().signal)

    expect(result.result).toMatchObject({
      ok: false,
      error: { code: 'ssh/forbidden', message: 'SSH targets require current user qualification and project sharing.' },
    })
    expect(JSON.stringify(result)).not.toContain('LOCAL_HOST_BYTES')
    expect(resolve).not.toHaveBeenCalled()
  })

  it('publishes SSH-bound observations only after the realm filesystem confirms the path', async () => {
    realmFsFor.mockReturnValue(realmFs() as never)
    const { ctx, session } = await sshHarness()
    const agentCtx = new Context()
    cleanups.push(() => agentCtx.fiber.dispose())
    const published: unknown[] = []
    const stop = subscribeWorkspaceFileChanges(ctx, {
      authority: undefined, signal: new AbortController().signal,
      publish: (frame) => { published.push(frame) }, fail: vi.fn(), validateRoot: async cwd => cwd,
    })
    cleanups.push(stop)

    // An observation whose subject carries no realm context must be dropped, never resolved on the host fs.
    ctx.emit('fs/observed', { targetKey: 'remote-file', displayPath: 'remote-file' } as never, { kind: 'absent' }, { agent: { session } })
    ctx.emit('fs/observed', { targetKey: 'remote-file', displayPath: 'remote-file' } as never,
      { kind: 'present', version: FsVersion('realm-v2') }, { agent: { session, ctx: agentCtx } })

    await vi.waitFor(() => { expect(published).toHaveLength(1) })
    expect(published[0]).toMatchObject({
      type: 'host/workspace-file-changed', sessionId: session.id, path: 'remote-file', present: true,
    })
  })

  it('refuses historical changes for an SSH-bound session with no agent resolver wired', async () => {
    const { api, session } = await changesHarness()

    const result = await api.diff(request({ sessionId: session.id, seq: 3, index: 0 }), new AbortController().signal)

    expect(result.result).toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
  })

  it('reads remote change snapshots through the bound session realm filesystem', async () => {
    realmFsFor.mockReturnValue(realmFs() as never)
    const agentCtx = new Context()
    cleanups.push(() => agentCtx.fiber.dispose())
    const resolver = vi.fn(async () => ({ agent: { ctx: agentCtx } as unknown as Agent }))
    const { api, ctx, session } = await changesHarness(resolver)
    const resolve = vi.spyOn(ctx.fs, 'resolve')

    const result = await api.diff(request({ sessionId: session.id, seq: 3, index: 0 }), new AbortController().signal)

    expect(result.result).toMatchObject({ ok: true })
    // Admission is re-verified after the comparison so a stale binding cannot leak bytes.
    expect(resolver).toHaveBeenCalledTimes(2)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('fails closed when the bound session agent exposes no realm filesystem', async () => {
    const agentCtx = new Context()
    cleanups.push(() => agentCtx.fiber.dispose())
    const { api, session } = await changesHarness(async () => ({ agent: { ctx: agentCtx } as unknown as Agent }))

    const result = await api.diff(request({ sessionId: session.id, seq: 3, index: 0 }), new AbortController().signal)

    expect(result.result).toMatchObject({ ok: false, error: { code: 'internal' } })
  })

  it('refuses a recorded file the realm filesystem reports outside its root', async () => {
    realmFsFor.mockReturnValue(realmFs(false) as never)
    const { api, session } = await changesHarness(async () => ({ agent: {} as Agent }))

    const result = await api.diff(request({ sessionId: session.id, seq: 3, index: 0 }), new AbortController().signal)

    expect(result.result).toMatchObject({ ok: false, error: { code: 'collaboration-forbidden' } })
  })

  it('answers with the binding refusal when realm admission is lost during recheck', async () => {
    realmFsFor.mockReturnValue(realmFs() as never)
    const resolver = vi.fn<(sessionId: SessionId) => Promise<{ agent: Agent } | { error: RpcError }>>()
      .mockResolvedValueOnce({ agent: {} as Agent })
      .mockResolvedValueOnce({
        error: { code: 'ssh/forbidden', message: 'SSH targets require current user qualification and project sharing.', details: {} },
      })
    const { api, session } = await changesHarness(resolver)

    const result = await api.diff(request({ sessionId: session.id, seq: 3, index: 0 }), new AbortController().signal)

    expect(result.result).toMatchObject({ ok: false, error: { code: 'ssh/forbidden' } })
  })

  it('answers the agent resolver refusal instead of reading the host filesystem', async () => {
    const { api, ctx, session } = await sshHarness(() => Promise.resolve({
      error: { code: 'ssh/forbidden', message: 'SSH targets require current user qualification and project sharing.', details: {} },
    }))
    const resolve = vi.spyOn(ctx.fs, 'resolve')

    const result = await api.read(request({ sessionId: session.id, path: 'same-name.txt' }), new AbortController().signal)

    expect(result.result).toMatchObject({ ok: false, error: { code: 'ssh/forbidden' } })
    expect(JSON.stringify(result)).not.toContain('LOCAL_HOST_BYTES')
    expect(resolve).not.toHaveBeenCalled()
  })

  it('fails closed when the mounted agent exposes no realm filesystem', async () => {
    const { api, ctx, session } = await sshHarness(agentCtx => Promise.resolve({
      agent: { ctx: agentCtx.extend({}) } as unknown as Agent,
    }))
    const resolve = vi.spyOn(ctx.fs, 'resolve')

    const result = await api.read(request({ sessionId: session.id, path: 'same-name.txt' }), new AbortController().signal)

    expect(result.result).toMatchObject({ ok: false, error: { code: 'internal' } })
    expect(JSON.stringify(result)).not.toContain('LOCAL_HOST_BYTES')
    expect(resolve).not.toHaveBeenCalled()
  })

  it('refuses a bound session when the runtime wires no agent resolver', async () => {
    const { api, ctx, session } = await sshHarness()
    const resolve = vi.spyOn(ctx.fs, 'resolve')

    const result = await api.read(request({ sessionId: session.id, path: 'same-name.txt' }), new AbortController().signal)

    expect(result.result).toMatchObject({ ok: false, error: { code: 'workspace-file/unknown-session' } })
    expect(JSON.stringify(result)).not.toContain('LOCAL_HOST_BYTES')
    expect(resolve).not.toHaveBeenCalled()
  })

  it('routes historical workspace changes through the bound session agent', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-workspace-ssh-changes-')))
    cleanups.push(() => { rmSync(root, { recursive: true, force: true }) })
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(LocalFileSystem, { cwd: root })
    ctx.provide('workspaceChanges', {
      summary: () => ({ turn: 1, cwd: root, files: [{ path: 'gone.txt', display: 'gone.txt', added: 0, deleted: 1 }], total: 1, added: 0, deleted: 1 }),
      diff: vi.fn(async () => null),
    })
    const api = createWorkspaceChangesApi(ctx, {
      authorize: () => Promise.resolve({ authority: undefined }),
      validateRoot: cwd => Promise.resolve(cwd),
      principalSignal: signal => signal,
      agent: () => Promise.resolve({
        error: { code: 'ssh/forbidden', message: 'SSH targets require current user qualification and project sharing.', details: {} },
      }),
    })
    const session = ctx.sessions.create(SessionId('ssh-changes'), { meta: { cwd: root, sshTarget: 41 } })
    const resolve = vi.spyOn(ctx.fs, 'resolve')

    const result = await api.diff(request({ sessionId: session.id, seq: 3, index: 0 }), new AbortController().signal)

    expect(result.result).toMatchObject({ ok: false, error: { code: 'ssh/forbidden' } })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('halts in-flight workspace-file drain at the next await boundary and settles quiescence on dispose', async () => {
    const { ctx, root, session } = await harness()
    writeFileSync(join(root, 'deferred.txt'), 'data')
    const target = await ctx.fs.resolve('deferred.txt')
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const resolveSpy = vi.spyOn(ctx.fs, 'resolve')
    const authorizeSpy = vi.fn()
    ctx.on('workspace-files/authorize', authorizeSpy)
    const published: unknown[] = []
    const failed = vi.fn()

    const stop = subscribeWorkspaceFileChanges(ctx, {
      authority: undefined,
      signal: new AbortController().signal,
      publish: (frame) => { published.push(frame) },
      fail: failed,
      validateRoot: async (cwd) => {
        entered.resolve(undefined)
        await release.promise
        return cwd
      },
    })

    ctx.emit('fs/observed', target, { kind: 'present', version: FsVersion('v-deferred') }, { agent: { session } })
    await entered.promise

    let disposed = false
    const stopping = stop().then(() => { disposed = true })
    await new Promise(resolve => setImmediate(resolve))
    expect(disposed).toBe(false)

    release.resolve(undefined)
    await stopping
    expect(disposed).toBe(true)
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(authorizeSpy).not.toHaveBeenCalled()
    expect(published).toEqual([])
    expect(failed).not.toHaveBeenCalled()
  })
})
