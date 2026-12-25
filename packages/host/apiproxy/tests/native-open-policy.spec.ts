import { Context } from '@deepseek-ai/cordis'
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SessionStore from '@deepseek-ai/dsh-session'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApiProxy } from '../src/api-proxy.ts'
import { nativeFileManager } from '../src/native-path-opener.ts'
import { RpcId } from '../src/api/rpc.ts'

import * as native from '../src/native-path-opener.ts'
import { supportsDesktopDocument } from '../src/api/index.ts'
import { verifyDesktopPath } from '../src/desktop-file.ts'

let root: string
let workspace: string
let documentPath: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-desktop-')))
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, root)
  workspace = join(root, 'workspace')
  await mkdir(workspace)
  documentPath = join(workspace, 'file.txt')
  await writeFile(documentPath, 'document')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

describe('native opening deployment policy', () => {
  it.each(['disabled', 'managed', 'execution-authority', 'gateway-runtime'] as const)('does not execute an opener in a %s deployment', async (policy) => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    ctx.provide('agents', { list: () => [] } as never)
    if (policy === 'managed') ctx.provide('collaboration', {
      capture: () => ({ participant: { scope: { kind: 'personal' } } }),
    } as never)
    if (policy === 'execution-authority') ctx.provide('executionAuthorityRequired', true)
    if (policy === 'gateway-runtime') ctx.provide('gatewayRuntime', { identity: { kind: 'personal', id: 'u1' }, current: () => undefined } as never)
    const open = vi.fn(async () => {})
    const api = createApiProxy(ctx, { cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }), canOpenPath: () => policy !== 'disabled', openPath: open })
    try {
      const described = await api.host.describe({ rpcId: RpcId('native-policy-describe'), payload: {} })
      expect(described.result).toMatchObject({ ok: true, value: { canOpenPath: false, fileManager: null } })
      const response = await api.host.openPath({ rpcId: RpcId('native-policy'), payload: { path: documentPath } }, new AbortController().signal)
      expect(response.result.ok).toBe(false)
      expect(open).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })

  it('offers a desktop copy for document suffixes on either path syntax', () => {
    expect(supportsDesktopDocument('C:\\work\\readme.MD')).toBe(true)
    expect(supportsDesktopDocument('/work/notes.pdf')).toBe(true)
    for (const name of ['.pdf', '/work/.pdf', '/work/name.pdf/file', 'C:\\work\\.txt', 'audio.ogg']) {
      expect(supportsDesktopDocument(name)).toBe(false)
    }
  })

  it.each(['copy', 'directory', 'reveal'] as const)('cancels and drains the %s opener on Host unload', async (intent) => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const entered = Promise.withResolvers<AbortSignal>()
    const release = Promise.withResolvers<undefined>()
    const open = async (_path: string, signal: AbortSignal) => { entered.resolve(signal); await release.promise }
    const api = createApiProxy(ctx, {
      cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
      canOpenPath: () => true, openDirectory: open, revealPath: open, openPath: open,
    })
    const request = api.host.openPath({
      rpcId: RpcId('desktop-dispose'), payload: {
        path: intent === 'directory' ? workspace : documentPath, action: intent === 'reveal' ? 'reveal' : 'open',
      },
    }, new AbortController().signal)
    const active = await entered.promise
    let closed = false
    const closing = ctx.fiber.dispose().then(() => { closed = true })
    try {
      await vi.waitFor(() => { expect(active.aborted || closed).toBe(true) })
      expect(closed).toBe(false)
      expect(active.aborted).toBe(true)
    } finally { release.resolve(undefined); await closing }
    expect((await request).result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  })

  it('keeps explicit desktop opening available', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const open = vi.fn(async () => {})
    const api = createApiProxy(ctx, { cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }), canOpenPath: () => true, openPath: open })
    try {
      const response = await api.host.openPath({ rpcId: RpcId('native-desktop'), payload: { path: documentPath } }, new AbortController().signal)
      expect(response.result).toEqual({ ok: true, value: { opened: true } })
      expect(open).toHaveBeenCalledOnce()
    } finally { await ctx.fiber.dispose() }
  })

  it.each([false, true])('keeps a delayed desktop read independent of a replaced document and retains only edits (edited: %s)', async (edited) => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    let copy = ''
    const api = createApiProxy(ctx, {
      cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
      openPath: async (path) => { copy = path },
    })
    try {
      const response = await api.host.openPath({ rpcId: RpcId('native-late-read'), payload: { path: documentPath } }, new AbortController().signal)
      expect(response.result.ok).toBe(true)
      await rename(documentPath, join(workspace, 'prior.txt'))
      await writeFile(documentPath, 'replacement')
      expect(await readFile(copy, 'utf8')).toBe('document')
      expect(basename(copy)).toBe('file.txt')
      if (process.platform !== 'win32') {
        expect((await stat(dirname(copy))).mode & 0o077).toBe(0)
        expect((await stat(copy)).mode & 0o177).toBe(0)
      }
      if (edited) await writeFile(copy, 'application edit')
      expect(await readFile(documentPath, 'utf8')).toBe('replacement')
      expect(await readFile(join(workspace, 'prior.txt'), 'utf8')).toBe('document')
    } finally { await ctx.fiber.dispose() }
    if (edited) expect(await readFile(copy, 'utf8')).toBe('application edit')
    else await expect(access(copy)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('routes reveal and explicit-application gestures to their own openers', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const open = vi.fn(async () => {})
    const reveal = vi.fn(async () => {})
    let copy = ''
    const openApplication = vi.fn(async (path: string, _application: string, _signal: AbortSignal) => { copy = path })
    const api = createApiProxy(ctx, {
      cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }), canOpenPath: () => true,
      openPath: open, revealPath: reveal, openFileApplication: openApplication,
    })
    try {
      const revealed = await api.host.openPath({ rpcId: RpcId('native-reveal'), payload: { path: documentPath, action: 'reveal' } }, new AbortController().signal)
      expect(revealed.result).toEqual({ ok: true, value: { opened: true } })
      expect(reveal).toHaveBeenCalledOnce()
      expect(open).not.toHaveBeenCalled()
      const chosen = await api.host.openPath({ rpcId: RpcId('native-app'), payload: { path: documentPath, application: 'com.editor.zed' } }, new AbortController().signal)
      expect(chosen.result).toEqual({ ok: true, value: { opened: true } })
      expect(copy).not.toBe(documentPath)
      expect(basename(copy)).toBe('file.txt')
      expect(await readFile(copy, 'utf8')).toBe('document')
      expect(openApplication).toHaveBeenCalledWith(copy, 'com.editor.zed', expect.any(AbortSignal))
      expect(reveal).toHaveBeenCalledWith(documentPath, expect.any(AbortSignal))
      expect(open).not.toHaveBeenCalled()
      openApplication.mockRejectedValueOnce(new Error('application no longer handles this file'))
      const stale = await api.host.openPath({ rpcId: RpcId('native-stale'), payload: { path: documentPath, application: 'com.editor.gone' } }, new AbortController().signal)
      expect(stale.result.ok).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it('serves file associations through the host face and reports the file manager on describe', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const applications = vi.fn(async () => [{ id: 'com.editor.zed', name: 'Zed', default: true, icon: null }])
    ctx.provide('agents', { list: () => [] } as never)
    const api = createApiProxy(ctx, {
      cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }), canOpenPath: () => true,
      fileApplications: applications,
    })
    try {
      const described = await api.host.describe({ rpcId: RpcId('native-describe'), payload: {} })
      expect(described.result).toMatchObject({ ok: true, value: { canOpenPath: true, fileManager: nativeFileManager() } })
      const served = await api.host.fileApplications({ rpcId: RpcId('native-apps'), payload: { path: documentPath } }, new AbortController().signal)
      expect(served.result).toEqual({ ok: true, value: { applications: [{ id: 'com.editor.zed', name: 'Zed', default: true, icon: null }] } })
      expect(applications).toHaveBeenCalledWith(documentPath, expect.any(AbortSignal))
      applications.mockRejectedValueOnce(new Error('launch services offline'))
      const failed = await api.host.fileApplications({ rpcId: RpcId('native-apps-fail'), payload: { path: documentPath } }, new AbortController().signal)
      expect(failed.result.ok).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it('answers an empty association list when native opening is unavailable', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const applications = vi.fn(async () => [{ id: 'com.editor.zed', name: 'Zed', default: true, icon: null }])
    const api = createApiProxy(ctx, {
      cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }), canOpenPath: () => false,
      fileApplications: applications,
    })
    try {
      const served = await api.host.fileApplications({ rpcId: RpcId('native-apps-empty'), payload: { path: documentPath } }, new AbortController().signal)
      expect(served.result).toEqual({ ok: true, value: { applications: [] } })
      expect(applications).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })
})

describe('desktop path verification', () => {
  it('hands a filesystem-verified absolute or relative path to the opener', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(LocalFileSystem)
    const open = vi.fn(async (_path: string) => {})
    const api = createApiProxy(ctx, {
      cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }), canOpenPath: () => true, openPath: open,
    })
    try {
      const signal = new AbortController().signal
      const absolute = await api.host.openPath({ rpcId: RpcId('native-verified-abs'), payload: { path: documentPath } }, signal)
      const relative = await api.host.openPath({ rpcId: RpcId('native-verified-rel'), payload: { path: 'file.txt' } }, signal)
      expect(absolute.result).toEqual({ ok: true, value: { opened: true } })
      expect(relative.result).toEqual({ ok: true, value: { opened: true } })
      const copies = open.mock.calls.map(([path]) => path)
      expect(new Set(copies).size).toBe(2)
      for (const copy of copies) {
        expect(copy).not.toBe(documentPath)
        expect(basename(copy)).toBe('file.txt')
        expect(await readFile(copy, 'utf8')).toBe('document')
      }
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['open', 'reveal'] as const)('rejects a path the filesystem cannot map before native %s', async (action) => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(LocalFileSystem)
    const mapping = vi.spyOn(ctx.fs, 'processPathFromHostPath').mockReturnValue(undefined)
    const open = vi.fn(async () => {})
    const api = createApiProxy(ctx, {
      cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }), canOpenPath: () => true, openPath: open, revealPath: open,
    })
    try {
      const response = await api.host.openPath({ rpcId: RpcId(`native-unmapped-${action}`), payload: { path: documentPath, action } }, new AbortController().signal)
      expect(mapping).toHaveBeenCalledWith(documentPath)
      expect(response.result).toMatchObject({ ok: false, error: { code: 'bad-request', message: 'path has no verified Host mapping through the filesystem' } })
      expect(open).not.toHaveBeenCalled()
    } finally { mapping.mockRestore(); await ctx.fiber.dispose() }
  })

  it('rejects a filesystem mapping that resolves to another process path', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(LocalFileSystem)
    const mapping = vi.spyOn(ctx.fs, 'processPath').mockReturnValue('/different/report.html')
    const open = vi.fn(async () => {})
    const api = createApiProxy(ctx, {
      cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }), canOpenPath: () => true, openPath: open,
    })
    try {
      const response = await api.host.openPath({ rpcId: RpcId('native-remapped'), payload: { path: documentPath } }, new AbortController().signal)
      expect(mapping).toHaveBeenCalled()
      expect(response.result).toMatchObject({ ok: false, error: { code: 'bad-request', message: 'path has no verified Host mapping through the filesystem' } })
      expect(open).not.toHaveBeenCalled()
    } finally { mapping.mockRestore(); await ctx.fiber.dispose() }
  })

  it('rejects an empty path and reports a filesystem round-trip failure', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(LocalFileSystem)
    const open = vi.fn(async () => {})
    const api = createApiProxy(ctx, {
      cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }), canOpenPath: () => true, openPath: open,
    })
    const resolving = vi.spyOn(ctx.fs, 'resolve')
    try {
      const empty = await api.host.openPath({ rpcId: RpcId('native-empty'), payload: { path: '' } }, new AbortController().signal)
      expect(empty.result).toMatchObject({ ok: false, error: { code: 'bad-request' } })
      resolving.mockRejectedValue(new Error('provider unavailable'))
      const failed = await api.host.openPath({ rpcId: RpcId('native-fs-error'), payload: { path: documentPath } }, new AbortController().signal)
      expect(failed.result).toMatchObject({ ok: false, error: { code: 'internal' } })
      resolving.mockRejectedValueOnce('filesystem unavailable')
      const reason = await api.host.openPath({ rpcId: RpcId('native-provider-reason'), payload: { path: documentPath } }, new AbortController().signal)
      expect(reason.result).toMatchObject({ ok: false, error: { code: 'internal', message: 'path verification failed: filesystem unavailable' } })
      expect(open).not.toHaveBeenCalled()
    } finally { resolving.mockRestore(); await ctx.fiber.dispose() }
  })

  it('bounds all desktop actions to admitted roots and keeps runnable items in the file manager', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(LocalFileSystem)
    const open = vi.fn(async () => {}), reveal = vi.fn(async () => {}), folder = vi.fn(async () => {})
    const chosen = vi.fn(async () => {}), handlers = vi.fn(async () => [])
    const second = join(root, 'registered'), outside = join(root, 'other.txt')
    await mkdir(second)
    await writeFile(join(second, 'readme.md'), 'registered')
    await writeFile(outside, 'other')
    ctx.provide('workspaceRegistry', { list: () => [{ path: second }] } as never)
    const api = createApiProxy(ctx, { cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }), canOpenPath: () => true,
      openPath: open, revealPath: reveal, openDirectory: folder, openFileApplication: chosen, fileApplications: handlers })
    const rpcId = RpcId('desktop-gestures'), signal = new AbortController().signal
    const submit = (path: string, action: 'open' | 'reveal' = 'open', application?: string) =>
      api.host.openPath({ rpcId, payload: { path, action, ...application === undefined ? {} : { application } } }, signal)
    try {
      await mkdir(join(workspace, 'Package.app'))
      await writeFile(join(workspace, 'sample.command'), 'fixture')
      for (const path of ['Package.app', 'sample.command']) {
        expect((await submit(path)).result).toMatchObject({ ok: false })
        expect((await submit(path, 'open', 'fixture.app')).result).toMatchObject({ ok: false })
        expect((await api.host.fileApplications({ rpcId, payload: { path } }, signal)).result).toMatchObject({ ok: false })
        expect((await submit(path, 'reveal')).result.ok).toBe(true)
      }
      expect((await submit('../other.txt')).result.ok).toBe(false)
      expect((await submit(outside, 'reveal')).result.ok).toBe(false)
      await symlink(root, join(workspace, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
      expect((await submit(join(workspace, 'alias', 'other.txt'))).result.ok).toBe(false)
      expect((await submit('absent.txt')).result.ok).toBe(false)
      if (nativeFileManager() !== 'explorer') {
        await chmod(documentPath, 0o700)
        expect((await submit(documentPath)).result.ok).toBe(false)
      }
      expect(open).not.toHaveBeenCalled()
      expect(chosen).not.toHaveBeenCalled()
      expect(handlers).not.toHaveBeenCalled()
      expect(reveal).toHaveBeenCalledTimes(2)
      expect((await submit(second)).result.ok).toBe(true)
      expect(folder).toHaveBeenCalledWith(second, expect.any(AbortSignal))
      const ordinary = join(workspace, 'docs.v2')
      await mkdir(ordinary)
      expect((await submit(ordinary)).result.ok).toBe(true)
      expect(folder).toHaveBeenCalledWith(ordinary, expect.any(AbortSignal))
      expect((await submit(join(second, 'readme.md'))).result.ok).toBe(true)
      expect(open).toHaveBeenCalledOnce()
    } finally { await ctx.fiber.dispose() }
  })

  it('uses Explorer document permissions on Windows mounts and rejects named file streams', async () => {
    const ctx = new Context()
    const desktop = vi.spyOn(native, 'nativeFileManager').mockReturnValue('explorer')
    const signal = new AbortController().signal
    try {
      await chmod(documentPath, 0o755)
      await expect(verifyDesktopPath(ctx, workspace, documentPath, false, signal)).resolves.toMatchObject({ verified: documentPath })
      await expect(verifyDesktopPath(ctx, workspace, 'file.txt:other.txt', true, signal)).resolves.toMatchObject({ error: { code: 'bad-request' } })
      await expect(verifyDesktopPath(ctx, workspace, workspace, false, signal)).resolves.toMatchObject({ directory: true })
    } finally { desktop.mockRestore(); await ctx.fiber.dispose() }
  })

  it('checks physical paths without an fs provider and rechecks a registered root before handoff', async () => {
    const ctx = new Context()
    const signal = new AbortController().signal
    try {
      await expect(verifyDesktopPath(ctx, workspace, root, true, signal)).resolves.toMatchObject({ error: { code: 'bad-request' } })
      const alias = join(workspace, 'alias')
      await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
      await expect(verifyDesktopPath(ctx, workspace, alias, true, signal)).resolves.toMatchObject({ error: { code: 'bad-request' } })
      const list = vi.fn().mockReturnValueOnce([{ path: root }]).mockReturnValue([])
      ctx.provide('workspaceRegistry', { list } as never)
      await expect(verifyDesktopPath(ctx, workspace, root, true, signal)).resolves.toMatchObject({ error: { code: 'bad-request' } })
      expect(list).toHaveBeenCalledTimes(2)
      await expect(verifyDesktopPath(ctx, workspace, documentPath, true, AbortSignal.abort())).resolves.toMatchObject({ error: { code: 'cancelled' } })
    } finally { await ctx.fiber.dispose() }
  })

  it('recognizes Finder package metadata and reports unreadable directory metadata', async () => {
    const ctx = new Context()
    const signal = new AbortController().signal
    const finder = vi.spyOn(native, 'nativeFileManager').mockReturnValue('finder')
    const contents = join(workspace, 'Contents')
    try {
      await writeFile(contents, 'ordinary file')
      await expect(verifyDesktopPath(ctx, workspace, workspace, false, signal)).resolves.toMatchObject({ directory: true })
      await expect(verifyDesktopPath(ctx, workspace, join(contents, 'missing'), false, signal)).resolves.toMatchObject({ error: { code: 'bad-request' } })
      await rm(contents)
      await mkdir(contents)
      await writeFile(join(contents, 'Info.plist'), 'package metadata fixture')
      await expect(verifyDesktopPath(ctx, workspace, workspace, false, signal)).resolves.toMatchObject({ error: { code: 'bad-request' } })
      await rm(join(contents, 'Info.plist'))
      if (process.platform !== 'win32') {
        await symlink('Info.plist', join(contents, 'Info.plist'))
        await expect(verifyDesktopPath(ctx, workspace, workspace, false, signal)).resolves.toMatchObject({ error: { code: 'internal' } })
      }
    } finally { finder.mockRestore(); await ctx.fiber.dispose() }
  })

  it('uses the same path verification for handler queries', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(LocalFileSystem)
    const applications = vi.fn(async () => [{ id: 'com.editor.zed', name: 'Zed', default: true, icon: null }])
    const api = createApiProxy(ctx, {
      cwd: workspace, defaultModelSelection: () => ({ provider: 'p', model: 'm' }), canOpenPath: () => true, fileApplications: applications,
    })
    const mapping = vi.spyOn(ctx.fs, 'processPathFromHostPath')
    try {
      const signal = new AbortController().signal
      const served = await api.host.fileApplications({ rpcId: RpcId('native-apps-verified'), payload: { path: documentPath } }, signal)
      expect(served.result).toMatchObject({ ok: true, value: { applications: [{ id: 'com.editor.zed' }] } })
      mapping.mockReturnValue(undefined)
      const refused = await api.host.fileApplications({ rpcId: RpcId('native-apps-unmapped'), payload: { path: documentPath } }, signal)
      expect(mapping).toHaveBeenCalledWith(documentPath)
      expect(refused.result).toMatchObject({ ok: false, error: { code: 'bad-request', message: 'path has no verified Host mapping through the filesystem' } })
      expect(applications).toHaveBeenCalledOnce()
    } finally { mapping.mockRestore(); await ctx.fiber.dispose() }
  })
})
