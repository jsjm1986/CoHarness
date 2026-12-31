/**
 * Streaming Workspace file download (GET/HEAD /api/workspaceFiles.download)
 * and upload (POST /api/workspaceFiles.upload) end-to-end through toFetchHandler.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { FsError } from '@deepseek-ai/dsh-fs'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { collaborationCapabilities, CollaborationError, type CollaborationAuthority } from '@deepseek-ai/dsh-collaboration'
import { createApiProxy, toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

function makeAuthority(mode: 'rw' | 'ro'): CollaborationAuthority {
  const participant = {
    userId: 1,
    username: 'alice',
    displayName: 'Alice',
    role: 'user' as const,
    scope: { kind: 'project' as const, projectId: 7, projectName: 'Project', mode },
  }
  return {
    participant,
    expiresAt: Date.now() + 60_000,
    signal: new AbortController().signal,
    capabilities: () => collaborationCapabilities(participant),
    readableSessionIds: ids => Promise.resolve(new Set(ids)),
    authorize: (sessionId, action) => {
      if (action === 'write' && mode === 'ro') return Promise.reject(new CollaborationError('forbidden'))
      return Promise.resolve({ sessionId, rootSessionId: sessionId, canRead: true, canWrite: mode === 'rw', canManage: false, mode })
    },
    claimInteraction: async () => false,
  }
}

async function createHarness(options: {
  maxBytes?: number
  maxUploadBytes?: number
  authority?: CollaborationAuthority
  registerLiveAgent?: boolean
} = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-ws-transfer-')))
  const root = join(base, 'workspace')
  mkdirSync(root, { recursive: true })
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  if (!options.registerLiveAgent) await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(LocalFileSystem)
  if (options.authority !== undefined) {
    ctx.provide('collaboration', { capture: () => options.authority } as never)
  }
  const session = ctx.sessions.create(SessionId('ws-transfer-session'), { meta: { cwd: root } })
  if (options.registerLiveAgent) {
    ctx.provide('agents', {
      get: (id: SessionId) => id === session.id ? { id, session, ctx } : undefined,
      list: () => [{ id: session.id, session, ctx }],
    } as never)
  }
  const api = createApiProxy(ctx, {
    cwd: root,
    defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
    ...(options.maxBytes === undefined ? {} : { workspaceFileMaxBytes: options.maxBytes }),
    ...(options.maxUploadBytes === undefined ? {} : { workspaceFileUploadMaxBytes: options.maxUploadBytes }),
  })
  const handler = toFetchHandler(api)
  cleanups.push(async () => {
    await ctx.fiber.dispose()
    rmSync(base, { recursive: true, force: true })
  })
  return { ctx, api, handler, root, base, session }
}

describe('workspaceFiles.download', () => {
  it('streams multi-chunk downloads with RFC 5987 headers and supports HEAD preflight without reading bytes', async () => {
    const { ctx, handler, root, session } = await createHarness({ maxBytes: 4 })
    const filePath = join(root, '报告.md')
    const content = '# 汇总\n1234567890'
    writeFileSync(filePath, content)
    const readSpy = vi.spyOn(ctx.fs, 'readByteRange')

    const url = `http://host/api/workspaceFiles.download?sessionId=${encodeURIComponent(session.id)}&path=${encodeURIComponent('报告.md')}`
    const head = await handler.fetch(new Request(url, { method: 'HEAD' }))
    expect(head.status).toBe(200)
    expect(head.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(head.headers.get('content-disposition')).toContain(`filename*=UTF-8''${encodeURIComponent('报告.md')}`)
    expect(head.headers.get('x-content-type-options')).toBe('nosniff')
    expect(head.headers.get('cache-control')).toBe('private, no-store')
    expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength(content)))
    expect(await head.text()).toBe('')
    expect(readSpy).not.toHaveBeenCalled()

    const get = await handler.fetch(new Request(url, { method: 'GET' }))
    expect(get.status).toBe(200)
    expect(await get.text()).toBe(content)
    expect(readSpy.mock.calls.length).toBeGreaterThan(1)
  })

  it('uses application/octet-stream for unknown or extensionless files and handles empty files', async () => {
    const { handler, root, session } = await createHarness()
    writeFileSync(join(root, 'README'), '')
    writeFileSync(join(root, 'archive.unknownext'), 'raw')

    const empty = await handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${session.id}&path=README`))
    expect(empty.status).toBe(200)
    expect(empty.headers.get('content-type')).toBe('application/octet-stream')
    expect(await empty.text()).toBe('')

    const unknown = await handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${session.id}&path=archive.unknownext`))
    expect(unknown.status).toBe(200)
    expect(unknown.headers.get('content-type')).toBe('application/octet-stream')
    expect(await unknown.text()).toBe('raw')
  })

  it('streams files when provider omits size, enforces collaboration read checks, and maps stale/internal errors', async () => {
    const denyRead = {
      ...makeAuthority('ro'),
      authorize: () => Promise.reject(new CollaborationError('forbidden')),
    }
    const denied = await createHarness({ authority: denyRead })
    writeFileSync(join(denied.root, 'a.txt'), 'a')
    expect((await denied.handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${denied.session.id}&path=a.txt`))).status).toBe(403)
    expect((await denied.handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${denied.session.id}&path=a.txt`, { method: 'HEAD' }))).status).toBe(403)

    const { ctx, handler, root, session } = await createHarness({ authority: makeAuthority('ro'), maxBytes: 4 })
    writeFileSync(join(root, 'nosize.txt'), 'abcd')
    const realInspect = ctx.fs.inspectPath.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'inspectPath').mockImplementationOnce(async (...args) => {
      const inspected = await realInspect(...args)
      if (inspected.kind !== 'found') return inspected
      const { size: _omitted, ...rest } = inspected.info
      return { kind: 'found', info: rest }
    })
    const res = await handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${session.id}&path=nosize.txt`))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBeNull()
    expect(await res.text()).toBe('abcd')

    vi.spyOn(ctx.fs, 'inspectPath').mockRejectedValueOnce(new FsError('changed', 'FS_STALE_VERSION'))
    expect((await handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${session.id}&path=nosize.txt`))).status).toBe(409)
    vi.spyOn(ctx.fs, 'inspectPath').mockRejectedValueOnce(new FsError('aborted', 'FS_ABORTED'))
    expect((await handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${session.id}&path=nosize.txt`, { method: 'HEAD' }))).status).toBe(499)
    vi.spyOn(ctx.fs, 'inspectPath').mockRejectedValueOnce(new FsError('io', 'FS_IO_ERROR'))
    expect((await handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${session.id}&path=nosize.txt`))).status).toBe(500)
  })

  it('binds HEAD and GET to the same canonical source and detects saved changes', async () => {
    const { handler, root, session } = await createHarness()
    const file = join(root, 'plan.html')
    const url = `http://host/api/workspaceFiles.download?sessionId=${session.id}&path=plan.html`
    writeFileSync(file, 'first')
    const head = await handler.fetch(new Request(url, { method: 'HEAD' }))
    const before = await handler.fetch(new Request(url))
    expect(await before.text()).toBe('first')
    expect(before.headers.get('x-dsh-workspace-source')).toMatch(/^[a-f0-9]{64}$/u)
    expect(before.headers.get('x-dsh-workspace-version')).toBe(head.headers.get('x-dsh-workspace-version'))
    writeFileSync(file, 'second')
    const after = await handler.fetch(new Request(url, { method: 'HEAD' }))
    expect(after.headers.get('x-dsh-workspace-source')).toBe(head.headers.get('x-dsh-workspace-source'))
    expect(after.headers.get('x-dsh-workspace-version')).not.toBe(head.headers.get('x-dsh-workspace-version'))
  })

  it('rejects bad queries, directories, missing files, traversal escapes, and symlinks', async () => {
    const { handler, root, base, session } = await createHarness()
    mkdirSync(join(root, 'dir'))
    writeFileSync(join(base, 'secret.txt'), 'secret')
    symlinkSync(join(base, 'secret.txt'), join(root, 'escape.txt'))

    expect((await handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${session.id}`))).status).toBe(400)
    expect((await handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${session.id}&path=dir`))).status).toBe(400)
    expect((await handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${session.id}&path=missing.txt`))).status).toBe(404)
    expect((await handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${session.id}&path=../secret.txt`))).status).toBe(403)
    expect((await handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${session.id}&path=escape.txt`))).status).toBe(403)
    expect((await handler.fetch(new Request(`http://host/api/workspaceFiles.download?sessionId=${SessionId('unknown')}&path=missing.txt`))).status).toBe(404)
  })

  it('handles stream cancellation, stale-version read errors, aborted signals, and missing handler 501/500', async () => {
    const { ctx, handler, root, session } = await createHarness({ maxBytes: 4 })
    writeFileSync(join(root, 'big.txt'), 'abcdefghij')
    const url = `http://host/api/workspaceFiles.download?sessionId=${session.id}&path=big.txt`

    // Cancel mid-stream
    const res = await handler.fetch(new Request(url))
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(Buffer.from(first.value!).toString()).toBe('abcd')
    await reader.cancel()

    // Mid-stream error surfaces on the reader
    vi.spyOn(ctx.fs, 'readByteRange').mockRejectedValueOnce(new FsError('stale', 'FS_STALE_VERSION'))
    const failing = await handler.fetch(new Request(url))
    await expect(failing.text()).rejects.toThrow()

    // Already aborted HEAD & GET
    const aborted = new AbortController()
    aborted.abort()
    expect((await handler.fetch(new Request(url, { method: 'HEAD', signal: aborted.signal }))).status).toBe(499)
    expect((await handler.fetch(new Request(url, { method: 'GET', signal: aborted.signal }))).status).toBe(499)

    // Missing downloads.workspaceFile -> 501; throwing handler -> 500
    const minimal = toFetchHandler({
      downloads: { sessionLog: async () => new Response() },
    } as never)
    expect((await minimal.fetch(new Request(url))).status).toBe(501)

    const crashing = toFetchHandler({
      downloads: {
        sessionLog: async () => new Response(),
        workspaceFile: async () => { throw new Error('boom') },
      },
    } as never)
    expect((await crashing.fetch(new Request(url))).status).toBe(500)
    expect((await crashing.fetch(new Request(url, { method: 'HEAD' }))).status).toBe(500)
  })
})

describe('workspaceFiles.upload', () => {
  it('uploads into root or subdirectories, emits fs/observed, handles 0-byte files, and avoids overwriting collisions', async () => {
    const { ctx, handler, root, session } = await createHarness({ registerLiveAgent: true })
    mkdirSync(join(root, 'docs'))
    const observed = vi.fn()
    ctx.on('fs/observed', observed)

    const upload = (directory: string, name: string, body: string | null) =>
      handler.fetch(new Request(
        `http://host/api/workspaceFiles.upload?sessionId=${encodeURIComponent(session.id)}&directory=${encodeURIComponent(directory)}&name=${encodeURIComponent(name)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          ...(body === null ? {} : { body }),
        },
      ))

    const first = await upload('.', 'notes.md', 'hello')
    expect(first.status).toBe(201)
    expect(await first.json()).toMatchObject({ path: 'notes.md', name: 'notes.md', bytes: 5 })
    expect(readFileSync(join(root, 'notes.md'), 'utf8')).toBe('hello')
    expect(observed).toHaveBeenCalledTimes(1)

    // Same name collides -> auto-renames to notes (1).md
    const second = await upload('.', 'notes.md', 'second')
    expect(second.status).toBe(201)
    expect(await second.json()).toMatchObject({ path: 'notes (1).md', name: 'notes (1).md', bytes: 6 })
    expect(readFileSync(join(root, 'notes.md'), 'utf8')).toBe('hello')
    expect(readFileSync(join(root, 'notes (1).md'), 'utf8')).toBe('second')

    // Dotfile without extension + subdirectory + empty body
    const dotfile = await upload('docs', '.env', null)
    expect(dotfile.status).toBe(201)
    expect(await dotfile.json()).toMatchObject({ path: 'docs/.env', name: '.env', bytes: 0 })
    const dotfile2 = await upload('docs', '.env', 'A=1')
    expect(dotfile2.status).toBe(201)
    expect(await dotfile2.json()).toMatchObject({ path: 'docs/.env (1)', name: '.env (1)', bytes: 3 })
  })

  it('retries when a concurrent write races on createIfAbsent', async () => {
    const { ctx, handler, root, session } = await createHarness()
    const realWrite = ctx.fs.writeBytes.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'writeBytes')
      .mockRejectedValueOnce(new FsError('race', 'FS_NOT_OBSERVED'))
      .mockImplementation((...args) => realWrite(...args))

    const res = await handler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${session.id}&name=race.txt`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'ok' },
    ))
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ path: 'race (1).txt', name: 'race (1).txt', bytes: 2 })
    expect(readFileSync(join(root, 'race (1).txt'), 'utf8')).toBe('ok')
  })

  it('handles write revocation mid-upload, target containment escape, provider I/O failures, and exhausted collisions', async () => {
    let calls = 0
    const revokingAuthority: CollaborationAuthority = {
      ...makeAuthority('rw'),
      authorize: (sessionId, action) => {
        calls += 1
        if (calls >= 2 && action === 'write') return Promise.reject(new CollaborationError('forbidden'))
        return Promise.resolve({ sessionId, rootSessionId: sessionId, canRead: true, canWrite: true, canManage: false, mode: 'rw' })
      },
    }
    const revoked = await createHarness({ authority: revokingAuthority })
    expect((await revoked.handler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${revoked.session.id}&name=revoked.txt`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'ok' },
    ))).status).toBe(403)

    const { ctx, handler, session } = await createHarness()
    // Target containment escape
    const realContains = ctx.fs.contains.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'contains')
      .mockImplementationOnce((...args) => realContains(...args))
      .mockReturnValueOnce(false)
    expect((await handler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${session.id}&name=escape.txt`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'ok' },
    ))).status).toBe(403)

    // Non-collision writeBytes error -> 500
    vi.spyOn(ctx.fs, 'writeBytes').mockRejectedValueOnce(new FsError('disk full', 'FS_IO_ERROR'))
    expect((await handler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${session.id}&name=io.txt`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'ok' },
    ))).status).toBe(500)

    // All candidate filenames occupied -> 409
    const realLstat = ctx.fs.lstat.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (path, opts, sig) => {
      if (path.startsWith('full')) return { type: 'file', size: 1, mtimeMs: 1 } as never
      return realLstat(path, opts, sig)
    })
    expect((await handler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${session.id}&name=full.txt`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'ok' },
    ))).status).toBe(409)
  })

  it('enforces write collaboration authorization, CSRF content-type, filename validation, and size bounds', async () => {
    const { handler: roHandler, session: roSession } = await createHarness({ authority: makeAuthority('ro') })
    const roRes = await roHandler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${roSession.id}&name=deny.txt`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'nope' },
    ))
    expect(roRes.status).toBe(403)

    const { handler, root, session } = await createHarness({ maxUploadBytes: 4 })
    writeFileSync(join(root, 'not-dir.txt'), 'file')

    // Wrong content-type -> 415
    expect((await handler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${session.id}&name=a.txt`,
      { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'ok' },
    ))).status).toBe(415)

    // Bad query / invalid content-length / invalid filename / non-directory target
    expect((await handler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${session.id}`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'ok' },
    ))).status).toBe(400)
    expect((await handler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${session.id}&name=a.txt`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'content-length': '-5' }, body: 'ok' },
    ))).status).toBe(400)
    expect((await handler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${session.id}&name=${encodeURIComponent('../bad.txt')}`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'ok' },
    ))).status).toBe(400)
    expect((await handler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${session.id}&directory=not-dir.txt&name=a.txt`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'ok' },
    ))).status).toBe(400)

    // Oversized by Content-Length header and by streamed body -> 413
    expect((await handler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${session.id}&name=big.txt`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'content-length': '10' }, body: '0123456789' },
    ))).status).toBe(413)
    expect((await handler.fetch(new Request(
      `http://host/api/workspaceFiles.upload?sessionId=${session.id}&name=big2.txt`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: '12345' },
    ))).status).toBe(413)

    // Missing handler 501 & throwing handler 500
    const url = `http://host/api/workspaceFiles.upload?sessionId=${session.id}&name=x.txt`
    const minimal = toFetchHandler({ downloads: { sessionLog: async () => new Response() } } as never)
    expect((await minimal.fetch(new Request(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' } }))).status).toBe(501)

    const crashing = toFetchHandler({
      downloads: {
        sessionLog: async () => new Response(),
        workspaceFileUpload: async () => { throw new Error('boom') },
      },
    } as never)
    expect((await crashing.fetch(new Request(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' } }))).status).toBe(500)
  })
})
