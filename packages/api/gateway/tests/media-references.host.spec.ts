import { appendFile, mkdir, mkdtemp, open, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, ServerResponse, type Server } from 'node:http'
import { EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { ConnectionHttpHandler } from '@deepseek-ai/dsh-client-connection'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { registerMediaReferences } from '../src/media-references.ts'

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const DEFAULT_LIMIT = 20 * 1024 * 1024

async function responseBytes(response: Response): Promise<Uint8Array> {
  return new Uint8Array(await response.arrayBuffer())
}

describe('registerMediaReferences /api/file', () => {
  let root: string
  const contexts: Context[] = []
  const servers: Server[] = []

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-media-references-')))
  })

  afterEach(async () => {
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
    await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => { resolve() })
    })))
    await rm(root, { recursive: true, force: true })
  })

  async function mount(maxBytes = DEFAULT_LIMIT, configure?: (ctx: Context) => void) {
    const ctx = new Context()
    contexts.push(ctx)
    let handler: ConnectionHttpHandler | undefined
    let prefix = ''
    let options: unknown
    const unregister = vi.fn(async () => {})
    ctx.provide('connection', {
      http: {
        handlePrefix: (path: string, registered: ConnectionHttpHandler, opts: unknown) => {
          prefix = path
          handler = registered
          options = opts
          return unregister
        },
      },
    } as never)
    ctx.provide('attachments', { imageLimits: { maxImageBytes: maxBytes } } as never)
    await ctx.plugin(LocalFileSystem, { cwd: root }).await()
    configure?.(ctx)
    await registerMediaReferences(ctx)
    if (handler === undefined) throw new Error('route not registered')
    const server = createServer((req, res) => { void handler!(req, res) })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return {
      call: (path: string, init?: RequestInit) => fetch(`${origin}/api/file?path=${encodeURIComponent(path)}`, init),
      raw: (url: string, init?: RequestInit) => fetch(`${origin}${url}`, init),
      fs: ctx.fs as LocalFileSystem,
      handler,
      prefix,
      options,
      unregister,
      dispose: () => ctx.fiber.dispose(),
    }
  }

  it('registers the trusted-host file subtree', async () => {
    const route = await mount()
    expect(route.prefix).toBe('/api/file')
    expect(route.options).toEqual({ authority: 'trusted-host' })
  })

  it('serves managed previews only through the Session reader', async () => {
    const workspaceMedia = vi.fn(async ({ head }: { head: boolean }) => ({
      ok: true as const, value: { path: 'preview.png', size: PNG_BYTES.byteLength, ...(head ? {} : { bytes: PNG_BYTES }) },
    }))
    const route = await mount(DEFAULT_LIMIT, (ctx) => {
      ctx.provide('executionAuthorityRequired', true)
      ctx.provide('apiProxy', { downloads: { workspaceMedia } } as never)
    })
    const resolve = vi.spyOn(route.fs, 'resolve')
    const path = join(root, 'preview.png')
    const url = `/api/file?path=${encodeURIComponent(path)}&sessionId=fixture.saved`
    expect(await responseBytes(await route.raw(url))).toEqual(PNG_BYTES)
    expect(workspaceMedia).toHaveBeenCalledWith({ sessionId: 'fixture.saved', path, head: false, maxBytes: DEFAULT_LIMIT }, expect.any(AbortSignal))
    const head = await route.raw(url, { method: 'HEAD' })
    expect(head.headers.get('content-length')).toBe(String(PNG_BYTES.byteLength))
    expect(head.body).toBeNull()
    expect((await route.call(path)).status).toBe(403)
    expect(workspaceMedia).toHaveBeenCalledTimes(2)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('serves metadata for a Windows workspace through the Session reader', async () => {
    const workspaceMedia = vi.fn(async () => ({ ok: true as const, value: { path: 'preview' } }))
    const route = await mount(DEFAULT_LIMIT, (ctx) => {
      ctx.provide('collaborationRequired', true)
      ctx.provide('apiProxy', { downloads: { workspaceMedia } } as never)
    })
    const path = String.raw`C:\review\preview`
    const response = await route.raw(`/api/file?path=${encodeURIComponent(path)}&sessionId=fixture`, { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.has('content-length')).toBe(false)
    expect(workspaceMedia).toHaveBeenCalledWith({ path, sessionId: 'fixture', head: true, maxBytes: DEFAULT_LIMIT }, expect.any(AbortSignal))
  })

  it.each([['workspace-file/not-found', 404], ['internal', 500]])(
    'relays the Session reader failure %s through the file route',
    async (code, status) => {
      const workspaceMedia = vi.fn(async () => ({ ok: false as const, error: { code } }))
      const route = await mount(DEFAULT_LIMIT, (ctx) => {
        ctx.provide('collaborationRequired', true)
        ctx.provide('apiProxy', { downloads: { workspaceMedia } } as never)
      })
      const path = encodeURIComponent(join(root, 'preview.png'))
      const reply = await route.raw(`/api/file?path=${path}&sessionId=fixture`)
      expect(reply.status).toBe(status)
      expect(await reply.text()).toBe(code)
    },
  )

  it('discards a Session preview when the browser disconnects during its read', async () => {
    const reading = Promise.withResolvers<AbortSignal>()
    const finish = Promise.withResolvers<Uint8Array>()
    const workspaceMedia = vi.fn(async (_input: unknown, signal: AbortSignal) => {
      reading.resolve(signal)
      return { ok: true as const, value: { path: 'preview.png', bytes: await finish.promise } }
    })
    const route = await mount(DEFAULT_LIMIT, (ctx) => {
      ctx.provide('collaborationRequired', true)
      ctx.provide('apiProxy', { downloads: { workspaceMedia } } as never)
    })
    const socket = new EventEmitter()
    const req = Object.assign(new EventEmitter(), {
      method: 'GET', url: `/api/file?path=${encodeURIComponent(join(root, 'preview.png'))}&sessionId=fixture`, socket,
    }) as Parameters<ConnectionHttpHandler>[0]
    const response = new ServerResponse(req)
    const writeHead = vi.spyOn(response, 'writeHead').mockReturnThis()
    const handling = route.handler(req, response)
    try {
      const signal = await reading.promise
      socket.emit('close')
      expect(signal.aborted).toBe(true)
    } finally {
      finish.resolve(PNG_BYTES)
      await handling
    }
    expect(writeHead).not.toHaveBeenCalled()
    expect(socket.listenerCount('close')).toBe(0)
  })

  it('requires a mounted Session reader in a managed runtime', async () => {
    const route = await mount(DEFAULT_LIMIT, (ctx) => { ctx.provide('collaborationRequired', true) })
    const resolve = vi.spyOn(route.fs, 'resolve')
    expect((await route.raw(`/api/file?sessionId=fixture&path=${encodeURIComponent(join(root, 'preview.png'))}`)).status).toBe(503)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('serves the inclusive image cap and refuses larger images for GET, HEAD and Range', async () => {
    const route = await mount(PNG_BYTES.length)
    const path = join(root, 'bounded.png')
    await writeFile(path, PNG_BYTES)
    expect(await responseBytes(await route.call(path))).toEqual(PNG_BYTES)
    await appendFile(path, new Uint8Array(1))
    expect((await route.call(path)).status).toBe(413)
    expect((await route.call(path, { headers: { range: 'bytes=0-0' } })).status).toBe(413)
    const head = await route.call(path, { method: 'HEAD' })
    expect(head.status).toBe(413)
    expect(head.body).toBeNull()
  })

  it('rejects a sparse 1 GiB image before content I/O', async () => {
    const route = await mount()
    const inspect = vi.fn()
    route.fs.internals.inspectReadBytesAfterStat = inspect
    const path = join(root, 'huge.png')
    const handle = await open(path, 'w')
    try {
      await handle.truncate(1024 * 1024 * 1024)
    } finally {
      await handle.close()
    }
    expect((await route.call(path)).status).toBe(413)
    expect(inspect).not.toHaveBeenCalled()
  })

  it('uses the filesystem byte reader to reject post-stat image growth', async () => {
    const route = await mount(PNG_BYTES.length)
    const path = join(root, 'growing.png')
    await writeFile(path, PNG_BYTES)
    route.fs.internals.inspectReadBytesAfterStat = async () => {
      await appendFile(path, new Uint8Array(1))
    }
    expect((await route.call(path)).status).toBe(413)
  })

  it.each([
    ['png', 'image/png'], ['svg', 'image/svg+xml'], ['mp4', 'video/mp4'], ['mp3', 'audio/mpeg'],
    ['txt', 'text/plain'], ['html', 'text/html'], ['bin', 'application/octet-stream'], ['', 'application/octet-stream'],
  ])('serves .%s files with their MIME type and response protections', async (extension, mediaType) => {
    const route = await mount()
    const path = join(root, `file${extension === '' ? '' : `.${extension}`}`)
    await writeFile(path, PNG_BYTES)
    const response = await route.call(path)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe(mediaType)
    expect(response.headers.get('content-length')).toBe(String(PNG_BYTES.length))
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
    expect(await responseBytes(response)).toEqual(PNG_BYTES)
  })

  it.each(['mp4', 'mp3', 'bin'])('applies the attachment byte cap to .%s files', async (extension) => {
    const route = await mount(PNG_BYTES.length)
    const path = join(root, `file.${extension}`)
    await writeFile(path, PNG_BYTES)
    expect(await responseBytes(await route.call(path))).toEqual(PNG_BYTES)
    await appendFile(path, new Uint8Array(1))
    expect((await route.call(path)).status).toBe(413)
    expect((await route.call(path, { method: 'HEAD' })).status).toBe(413)
  })

  it('ignores Range headers and returns complete bodies without advertising ranges', async () => {
    const route = await mount()
    const path = join(root, 'clip.mp4')
    await writeFile(path, PNG_BYTES)
    for (const range of ['bytes=0-3', 'bytes=-4', 'bytes=999-', 'bytes=abc', 'items=0-0', 'bytes=0-1,3-4']) {
      const response = await route.call(path, { headers: { range } })
      expect(response.status).toBe(200)
      expect(response.headers.get('accept-ranges')).toBeNull()
      expect(response.headers.get('content-range')).toBeNull()
      expect(await responseBytes(response)).toEqual(PNG_BYTES)
    }
  })

  it('answers HEAD without reading content and reports missing and non-regular files', async () => {
    const route = await mount()
    const path = join(root, 'image.png')
    await writeFile(path, PNG_BYTES)
    const read = vi.spyOn(route.fs, 'readBytes')
    const response = await route.call(path, { method: 'HEAD', headers: { range: 'bytes=0-3' } })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe(String(PNG_BYTES.length))
    expect(response.body).toBeNull()
    expect(read).not.toHaveBeenCalled()
    expect((await route.call(join(root, 'missing'), { method: 'HEAD' })).status).toBe(404)
    expect((await route.call(root, { method: 'HEAD' })).status).toBe(403)
    vi.spyOn(route.fs, 'stat').mockResolvedValue({ type: 'file', version: FsVersion('v1') })
    expect((await route.call(path, { method: 'HEAD' })).headers.get('content-length')).toBeNull()
  })

  it('rejects malformed paths, absent files, and directories', async () => {
    const route = await mount()
    expect((await route.raw('/api/file')).status).toBe(400)
    for (const path of ['', 'relative.png', '/a\0b.png']) {
      expect((await route.call(path)).status).toBe(400)
    }
    const head = await route.call('', { method: 'HEAD' })
    expect(head.status).toBe(400)
    expect(head.body).toBeNull()
    expect((await route.call(join(root, 'missing.png'))).status).toBe(404)
    await mkdir(join(root, 'frames.png'))
    expect((await route.call(join(root, 'frames.png'))).status).toBe(403)
  })

  it('rejects a request carrying no url', async () => {
    const route = await mount()
    const req = new EventEmitter() as Parameters<ConnectionHttpHandler>[0]
    req.method = 'GET'
    req.socket = new EventEmitter() as never
    const res = new ServerResponse(req)
    const writeHead = vi.spyOn(res, 'writeHead').mockReturnThis()
    const end = vi.spyOn(res, 'end').mockReturnThis()
    await route.handler(req, res)
    expect(writeHead).toHaveBeenCalledWith(400, expect.anything())
    expect(end).toHaveBeenCalledWith('missing path')
  })

  it('rejects unsupported methods', async () => {
    const route = await mount()
    expect((await route.raw('/api/file?path=%2Ftmp%2Fx.png', { method: 'POST' })).status).toBe(405)
    expect((await route.raw('/api/file?path=%2Ftmp%2Fx.png', { method: 'DELETE' })).status).toBe(405)
  })

  it('reads files and symlink targets outside the default cwd without a workspace registry', async () => {
    const route = await mount()
    const outside = await mkdtemp(join(tmpdir(), 'dsh-media-outside-'))
    try {
      const path = join(outside, 'image.png')
      await writeFile(path, PNG_BYTES)
      expect(await responseBytes(await route.call(path))).toEqual(PNG_BYTES)
      const link = join(root, 'linked.png')
      await symlink(path, link)
      expect(await responseBytes(await route.call(link))).toEqual(PNG_BYTES)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('rejects a FIFO before opening it', async () => {
    const route = await mount()
    const path = join(root, 'stream.png')
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    await promisify(execFile)('mkfifo', [path])
    expect((await route.call(path)).status).toBe(403)
  })

  it('reads opaque remote targets through ctx.fs and preserves provider failures', async () => {
    const route = await mount()
    const target = { targetKey: FsTargetKey('opaque-remote-id'), displayPath: '/remote/photo.png' }
    vi.spyOn(route.fs, 'resolve').mockResolvedValue(target)
    const read = vi.spyOn(route.fs, 'readBytes').mockResolvedValue(PNG_BYTES)
    expect(await responseBytes(await route.call('/remote/photo.png'))).toEqual(PNG_BYTES)
    expect(read).toHaveBeenCalledWith(target, expect.any(AbortSignal), DEFAULT_LIMIT)
    for (const [code, status] of [
      ['FS_PERMISSION_DENIED', 403], ['FS_SANDBOX_DENIED', 403], ['FS_NOT_FOUND', 404],
      ['FS_NOT_REGULAR_FILE', 403], ['FS_TOO_LARGE', 413], ['FS_IO_ERROR', 500],
    ] as const) {
      read.mockRejectedValueOnce(new FsError('provider rejected read', code))
      expect((await route.call('/remote/photo.png')).status).toBe(status)
    }
    // Non-FsError throws escape the handler; Connection owns the surfaced fault.
    read.mockRejectedValueOnce(new Error('provider bug'))
    const req = new EventEmitter() as Parameters<ConnectionHttpHandler>[0]
    req.method = 'GET'
    req.url = '/api/file?path=%2Fremote%2Fphoto.png'
    req.socket = new EventEmitter() as never
    const res = { writeHead: vi.fn(), end: vi.fn() } as never
    await expect(route.handler(req, res)).rejects.toThrow('provider bug')
  })

  it('serves an empty file and aborts an in-flight read on socket close', async () => {
    const route = await mount()
    const path = join(root, 'empty.png')
    await writeFile(path, '')
    const response = await route.call(path)
    expect(response.headers.get('content-length')).toBe('0')
    expect(await response.text()).toBe('')

    // Drive the handler directly: a destroyed keep-alive socket is the only
    // disconnect signal an in-flight bounded read can observe.
    vi.spyOn(route.fs, 'readBytes').mockImplementation((_target, signal) => new Promise((_, reject) => {
      if (signal?.aborted === true) {
        reject(new FsError('aborted', 'FS_ABORTED'))
        return
      }
      signal?.addEventListener('abort', () => { reject(new FsError('aborted', 'FS_ABORTED')) })
    }))
    const req = new EventEmitter() as Parameters<ConnectionHttpHandler>[0]
    req.method = 'GET'
    req.url = `/api/file?path=${encodeURIComponent(path)}`
    req.socket = new EventEmitter() as never
    const writeHead = vi.fn()
    const res = { writeHead, end: vi.fn() } as never
    const pending = route.handler(req, res)
    req.socket.emit('close')
    await pending
    expect(writeHead).toHaveBeenCalledWith(499, expect.objectContaining({ 'X-Content-Type-Options': 'nosniff' }))
  })

  it('unregisters the route on disposal', async () => {
    const route = await mount()
    await route.dispose()
    expect(route.unregister).toHaveBeenCalledTimes(1)
  })
})
