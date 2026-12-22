// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import {
  canOpenNativeWorkspacePath,
  downloadBlob,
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
