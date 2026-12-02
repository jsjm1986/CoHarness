/**
 * Authenticated GET/HEAD `/api/file` serves bounded file previews. Managed
 * requests use the Session workspace reader. An independent Host serves files
 * through its filesystem provider after Connection admits the browser.
 * @module @deepseek-ai/dsh-api-gateway/media-references
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute, posix, win32 } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-client-connection'
import { FsError, type FileSystem } from '@deepseek-ai/dsh-fs'
import { SessionId } from '@deepseek-ai/dsh-session'
import mime from 'mime-types'

const BASE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  // HTML and SVG files may be opened directly on the authenticated API origin.
  'Content-Security-Policy': "sandbox; default-src 'none'",
}

const FS_STATUSES: Partial<Record<FsError['code'], number>> = {
  FS_NOT_FOUND: 404,
  FS_NOT_REGULAR_FILE: 403,
  FS_PERMISSION_DENIED: 403,
  FS_SANDBOX_DENIED: 403,
  FS_TOO_LARGE: 413,
  FS_ABORTED: 499,
}

const WORKSPACE_STATUSES: Readonly<Record<string, number>> = {
  'collaboration-forbidden': 403,
  'ssh/forbidden': 403,
  'workspace-file/outside-workspace': 403,
  'workspace-file/not-regular-file': 403,
  'workspace-file/not-directory': 404,
  'workspace-file/not-found': 404,
  'workspace-file/unknown-session': 404,
  'workspace-file/stale-version': 409,
  'workspace-file/too-large': 413,
  cancelled: 499,
}

async function serveFile(
  req: IncomingMessage, res: ServerResponse, ctx: Context, fs: FileSystem, maxBytes: number, managed: boolean,
): Promise<void> {
  const head = req.method === 'HEAD'
  const fail = (status: number, text: string): void => {
    res.writeHead(status, BASE_HEADERS)
    res.end(head ? undefined : text)
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    fail(405, 'method not allowed')
    return
  }
  const query = new URL(req.url ?? '/', 'http://dsh.internal').searchParams
  const path = query.get('path')
  if (path === null || path.length === 0) {
    fail(400, 'missing path')
    return
  }
  const absolute = managed ? posix.isAbsolute(path) || win32.isAbsolute(path) : isAbsolute(path)
  if (path.includes('\0') || !absolute) {
    fail(400, 'absolute path required')
    return
  }
  const abort = new AbortController()
  // A keep-alive socket outlives one request, so socket close is the only
  // reliable client-disconnect signal for an in-flight bounded read.
  const disconnect = (): void => { abort.abort() }
  req.socket.once('close', disconnect)
  try {
    if (managed) {
      const sessionId = query.get('sessionId')
      if (sessionId === null || !/^[a-zA-Z0-9_-]{1,160}$/u.test(sessionId)) {
        fail(403, 'an authorized Session is required')
        return
      }
      const downloads = ctx.get('apiProxy')?.downloads
      if (downloads?.workspaceMedia === undefined) {
        fail(503, 'workspace file service is unavailable')
        return
      }
      const result = await downloads.workspaceMedia({ sessionId: SessionId(sessionId), path, head, maxBytes }, abort.signal)
      if (abort.signal.aborted) return
      if (!result.ok) {
        fail(WORKSPACE_STATUSES[result.error.code] ?? 500, result.error.code)
        return
      }
      const file = result.value
      const size = file.bytes?.byteLength ?? file.size
      res.writeHead(200, {
        ...BASE_HEADERS,
        'Content-Type': mime.lookup(file.path) || 'application/octet-stream',
        ...(size === undefined ? {} : { 'Content-Length': String(size) }),
      })
      res.end(file.bytes?.slice())
      return
    }
    const target = await fs.resolve(path, { signal: abort.signal })
    const mediaType = mime.lookup(target.displayPath) || 'application/octet-stream'
    const headers: Record<string, string> = { ...BASE_HEADERS, 'Content-Type': mediaType }
    if (head) {
      const info = await fs.stat(target, abort.signal)
      if (info === undefined) {
        fail(404, 'not found')
        return
      }
      if (info.type !== 'file') {
        fail(403, 'not a regular file')
        return
      }
      if (info.size !== undefined) {
        if (info.size > maxBytes) {
          fail(413, 'file exceeds byte limit')
          return
        }
        headers['Content-Length'] = String(info.size)
      }
      res.writeHead(200, headers)
      res.end()
      return
    }
    const bytes = await fs.readBytes(target, abort.signal, maxBytes)
    headers['Content-Length'] = String(bytes.byteLength)
    res.writeHead(200, headers)
    res.end(bytes.slice())
  } catch (error: unknown) {
    if (!(error instanceof FsError)) throw error
    fail(FS_STATUSES[error.code] ?? 500, error.code)
  } finally {
    req.socket.removeListener('close', disconnect)
  }
}

/**
 * File-display contribution mounted when the host composes Connection and a
 * filesystem provider. The attachment service supplies the preview byte limit.
 * @param ctx - host context carrying the connection, fs, and attachments services.
 * @returns the route fiber; it resolves once Connection, fs, and attachments are active.
 */
export function registerMediaReferences(ctx: Context): Fiber & PromiseLike<Fiber> {
  return ctx.inject(['connection', 'fs', 'attachments'], (routeCtx) => {
    const maxBytes = routeCtx.attachments.imageLimits.maxImageBytes
    let managed = false
    const observe = (): void => {
      managed ||= routeCtx.root.get('executionAuthorityRequired') === true || routeCtx.get('executionAuthority') !== undefined
        || routeCtx.root.get('collaborationRequired') === true || routeCtx.get('collaboration') !== undefined
    }
    observe()
    routeCtx.on('internal/service', observe)
    routeCtx.effect(() => routeCtx.connection.http.handlePrefix(
      '/api/file',
      (req, res) => {
        observe()
        return serveFile(req, res, routeCtx, routeCtx.fs, maxBytes, managed)
      },
      { authority: 'trusted-host' },
    ), 'api-gateway: /api/file')
  })
}
