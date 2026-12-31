// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { clientSessionKey, type ClientRuntimeId } from '@deepseek-ai/dsh-host-apiproxy/api'
import {
  bindBrowserExport,
  browserDownloadNotice,
  canOpenNativeWorkspacePath,
  downloadBlob,
  downloadBrowserFile,
  downloadTextFile,
  downloadWorkspaceFile,
  safeDownloadFilename,
  triggerBrowserDownload,
  uploadWorkspaceFile,
  workspaceFileDownloadUrl,
  workspaceFileUploadUrl,
} from '../src/client/workspace-file-transfer.ts'
import { observeUserDocSave } from '../src/client/userdoc-save.ts'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const sid = 'sess-1' as SessionId

describe('canOpenNativeWorkspacePath', () => {
  it('permits only unmanaged loopback base targets with canOpenPath enabled', () => {
    expect(canOpenNativeWorkspacePath({ isLoopback: true }, { canOpenPath: true, executionAuthorityRequired: false })).toBe(true)
    expect(canOpenNativeWorkspacePath({ isLoopback: false }, { canOpenPath: true, executionAuthorityRequired: false })).toBe(false)
    expect(canOpenNativeWorkspacePath({ isLoopback: true }, { canOpenPath: true, executionAuthorityRequired: true })).toBe(false)
    expect(canOpenNativeWorkspacePath({ isLoopback: true }, { canOpenPath: false, executionAuthorityRequired: false })).toBe(false)
    expect(canOpenNativeWorkspacePath({ isLoopback: true }, undefined)).toBe(false)
    expect(canOpenNativeWorkspacePath(
      { isLoopback: true },
      { canOpenPath: true, executionAuthorityRequired: false },
      { kind: 'personal', nodeId: 'node-2' as never },
    )).toBe(false)
  })
})

describe('workspace file transfer URLs', () => {
  const runtimeId = 'c0d3a7d0-044b-46c6-85f2-ca5893b0beef' as ClientRuntimeId
  const project = { kind: 'project', projectId: 7, runtimeId } as const
  it.each([{ kind: 'personal', runtimeId } as const, project])('routes a $kind browser key to the original Session for both directions', (owner) => {
    const key = clientSessionKey(owner, sid)
    const connection = { privateResourceUrl: (path: string) => path + '&dshPrincipal=9' }
    for (const url of [
      workspaceFileDownloadUrl(connection, key, '资料/a #1.txt'),
      workspaceFileDownloadUrl(connection, key, '资料/a #1.txt', { kind: 'base' }),
      workspaceFileUploadUrl(connection, key, '资料', 'a #1.txt', owner),
      workspaceFileUploadUrl(connection, key, '资料', 'a #1.txt', { kind: 'base' }),
    ]) {
      const params = new URL(url, 'https://test.invalid').searchParams
      expect(params.get('sessionId')).toBe(sid)
      expect(params.get('dshTarget')).toBe(owner.kind === 'personal' ? 'personal' : 'project:7')
      expect(params.get('dshRuntime')).toBe(runtimeId)
      expect(params.get('dshPrincipal')).toBe('9')
    }
    const legacy = clientSessionKey({ kind: 'personal' }, sid)
    expect(workspaceFileDownloadUrl({}, legacy, 'a.txt')).toBe('api/workspaceFiles.download?sessionId=sess-1&path=a.txt&dshTarget=personal')
  })

  it('refuses another scope or allocation before transferring a byte', async () => {
    const key = clientSessionKey(project, sid)
    const fetcher = vi.fn()
    for (const target of [
      { kind: 'personal', runtimeId }, { ...project, projectId: 8 },
      { ...project, runtimeId: '00000000-0000-4000-8000-000000000001' as ClientRuntimeId },
    ] as const) {
      expect(await downloadWorkspaceFile({}, key, 'a', { target, fetcher })).toMatchObject({ ok: false })
      await expect(uploadWorkspaceFile({}, key, '.', new Blob(), { target, fetcher })).rejects.toThrow('another runtime')
    }
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('builds runtime-addressed and principal-pinned download and upload URLs', () => {
    const pinned = {
      privateResourceUrl: (url: string) => `${url}&dshPrincipal=acc-7`,
    }
    expect(workspaceFileDownloadUrl(pinned, sid, 'docs/报告.md'))
      .toBe('api/workspaceFiles.download?sessionId=sess-1&path=docs%2F%E6%8A%A5%E5%91%8A.md&dshPrincipal=acc-7')
    expect(workspaceFileDownloadUrl(
      {},
      sid,
      'a.txt',
      { kind: 'project', projectId: 7, runtimeId: 'rt-2' as never },
    )).toContain('dshRuntime=rt-2')

    expect(workspaceFileUploadUrl(pinned, sid, 'docs', 'hello.txt'))
      .toBe('api/workspaceFiles.upload?sessionId=sess-1&directory=docs&name=hello.txt&dshPrincipal=acc-7')
    expect(workspaceFileUploadUrl({}, sid, '.', 'plain.bin'))
      .toBe('api/workspaceFiles.upload?sessionId=sess-1&directory=.&name=plain.bin')
  })
})

describe('downloadWorkspaceFile and blob downloads', () => {
  it('rejects inline names containing attachment and a transfer canceled during preflight', async () => {
    const trigger = vi.fn()
    const controller = new AbortController()
    const run = (disposition: string) => downloadBrowserFile(() => '/api/documents/content', {
      fetcher: async () => new Response(null, { headers: { 'content-disposition': disposition } }),
      signal: controller.signal, trigger,
    })
    expect((await run('inline; filename="attachment.txt"')).ok).toBe(false)
    const pending = run('attachment')
    controller.abort()
    expect((await pending).ok).toBe(false)
    expect(trigger).not.toHaveBeenCalled()
  })

  it('waits for export permission before dispatch and drops stale approvals after a document switch', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const authorization = Promise.withResolvers<boolean>()
    const check = vi.fn(() => authorization.promise)
    const dispose = bindBrowserExport(check)
    triggerBrowserDownload('blob:earlier', 'notes.md')
    expect(check).toHaveBeenCalledWith('notes.md')
    expect(click).not.toHaveBeenCalled()
    dispose()
    authorization.resolve(true)
    await authorization.promise
    expect(click).not.toHaveBeenCalled()
    const unbind = bindBrowserExport(async name => name === 'allowed.csv')
    try {
      triggerBrowserDownload('blob:blocked', 'blocked.csv')
      triggerBrowserDownload('blob:permitted', 'allowed.csv')
      await Promise.resolve()
      expect(click).toHaveBeenCalledTimes(1)
    } finally { unbind() }
  })

  it('runs HEAD preflight and triggers browser download on valid attachment headers', async () => {
    const trigger = vi.fn()
    const fetcher = vi.fn(async () => new Response(null, {
      status: 200,
      headers: { 'content-disposition': 'attachment; filename="report.md"' },
    }))
    const outcome = await downloadWorkspaceFile({}, sid, 'reports/report.md', { fetcher, trigger })
    expect(outcome).toEqual({ ok: true })
    expect(fetcher).toHaveBeenCalledWith(
      'api/workspaceFiles.download?sessionId=sess-1&path=reports%2Freport.md',
      expect.objectContaining({ method: 'HEAD', credentials: 'same-origin' }),
    )
    expect(trigger).toHaveBeenCalledWith('api/workspaceFiles.download?sessionId=sess-1&path=reports%2Freport.md', 'report.md')
  })

  it('refuses HTTP errors, non-attachment waiting pages, and network failures', async () => {
    const trigger = vi.fn()
    const notFound = await downloadWorkspaceFile({}, sid, 'x.txt', {
      fetcher: async () => new Response(null, { status: 404 }),
      trigger,
    })
    expect(notFound).toEqual({ ok: false, status: 404, message: 'HTTP 404' })

    const htmlWait = await downloadWorkspaceFile({}, sid, 'x.txt', {
      fetcher: async () => new Response(null, { status: 200, headers: { 'content-type': 'text/html' } }),
      trigger,
    })
    expect(htmlWait).toMatchObject({ ok: false, status: 200 })

    const err = await downloadWorkspaceFile({}, sid, 'x.txt', {
      fetcher: async () => { throw new Error('network down') },
      trigger,
    })
    expect(err).toEqual({ ok: false, message: 'network down' })

    const nonError = await downloadWorkspaceFile({}, sid, 'x.txt', {
      fetcher: async () => { throw 'offline' },
      trigger,
    })
    expect(nonError).toEqual({ ok: false, message: 'offline' })
    expect(trigger).not.toHaveBeenCalled()
  })

  it('triggers anchor downloads and revokes object URLs for blobs and text', () => {
    vi.useFakeTimers()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-1')
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    triggerBrowserDownload('/api/file', 'a.txt')
    expect(click).toHaveBeenCalledTimes(1)

    downloadBlob(new Blob(['abc']), 'abc.bin')
    downloadTextFile('# title', 'doc.md', 'text/markdown; charset=utf-8')
    expect(createUrl).toHaveBeenCalledTimes(2)
    expect(click).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(60_000)
    expect(revokeUrl).toHaveBeenCalledTimes(2)
  })
})

it('distinguishes browser handoff from access, missing file and transport failures', () => {
  expect(browserDownloadNotice({ ok: true })).toBe('download.started')
  for (const status of [401, 403]) {
    expect(browserDownloadNotice({ ok: false, status, message: '' })).toBe('download.denied')
  }
  expect(browserDownloadNotice({ ok: false, status: 404, message: '' })).toBe('download.missing')
  expect(browserDownloadNotice({ ok: false, message: '' })).toBe('download.failed')
})

describe('uploadWorkspaceFile', () => {
  it('posts raw bytes with application/octet-stream and parses 201 JSON metadata', async () => {
    const fetcher = vi.fn(async () => Response.json({ path: 'docs/a.txt', name: 'a.txt', bytes: 5, version: 'v1' }, { status: 201 }))
    const file = new File(['hello'], 'a.txt', { type: 'text/plain' })
    const signal = new AbortController().signal
    const uploaded = await uploadWorkspaceFile({}, sid, 'docs', file, { fetcher, signal })
    expect(uploaded).toEqual({ path: 'docs/a.txt', name: 'a.txt', bytes: 5, version: 'v1' })
    expect(fetcher).toHaveBeenCalledWith(
      'api/workspaceFiles.upload?sessionId=sess-1&directory=docs&name=a.txt',
      expect.objectContaining({
        method: 'POST',
        mode: 'same-origin',
        redirect: 'error',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/octet-stream' },
        signal,
      }),
    )
  })

  it('throws the server error text or fallback HTTP status on failure', async () => {
    const blob = new Blob(['x'])
    await expect(uploadWorkspaceFile({}, sid, '.', blob, {
      fetcher: async () => new Response('Workspace is read-only', { status: 403 }),
    })).rejects.toThrow('Workspace is read-only')

    await expect(uploadWorkspaceFile({}, sid, '.', blob, {
      fetcher: async () => new Response('', { status: 413 }),
    })).rejects.toThrow('Upload failed (HTTP 413)')
  })
})

describe('safeDownloadFilename and observeUserDocSave', () => {
  it('sanitizes headings, strips forbidden filename characters, and preserves matching suffixes', () => {
    expect(safeDownloadFilename('## Report: Q4 / 2026?', 'fallback', 'md')).toBe('Report Q4 2026.md')
    expect(safeDownloadFilename('notes.MD', 'fallback', '.md')).toBe('notes.MD')
    expect(safeDownloadFilename('...///...', 'reply', 'md')).toBe('reply.md')
  })

  it('tracks dynamic userDocSave service provision and withdrawal', () => {
    const ctx = new Context()
    const obs = observeUserDocSave(ctx)
    const changed = vi.fn()
    const stop = obs.subscribe(changed)
    expect(obs.getSnapshot()).toBe(false)
    const withdraw = ctx.provide('userDocSave', { open: vi.fn() })
    expect(obs.getSnapshot()).toBe(true)
    expect(changed).toHaveBeenCalledTimes(1)
    withdraw()
    expect(obs.getSnapshot()).toBe(false)
    expect(changed).toHaveBeenCalledTimes(2)
    stop()
  })
})
