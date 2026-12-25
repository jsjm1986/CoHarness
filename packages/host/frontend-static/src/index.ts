/**
 * @deepseek-ai/dsh-host-frontend-static — SPA dist server over the webserver
 * fallback seat: serves the built frontend directory with explicit index
 * entry points. A readable index renders at the dist root and configured index
 * path; missing paths return 404, traversal outside the dist root is 403,
 * unknown extensions ship as octet-stream, and non-GET/HEAD is 405. Every
 * index response runs through the webserver's index render (structured
 * injection rows, then raw taps). The dist location is workspace knowledge of
 * the composing application, so `distIndex` is typically supplied through a
 * `!!js` expression, never hardcoded by a deployment.
 * @module @deepseek-ai/dsh-host-frontend-static
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { precompressBody, renderIndexInjections, selectVariant } from '@deepseek-ai/dsh-host-webserver'
import type { PrecompressedBody } from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'

/** Stable Cordis plugin name. */
export const name = 'frontend-static'

/** Services required before the authenticated fallback seat can be claimed. */
export const inject = ['webServer', 'connection']

/** Plugin config: the dist anchor. */
export interface Config {
  /** Absolute path of index.html inside the dist root. */
  distIndex: string
}

export const Config: z<Config> = z.object({
  distIndex: z.string().required(),
})

const HTML_MIME = 'text/html; charset=utf-8'

const MIME: Record<string, string> = {
  '.html': HTML_MIME,
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.map': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
}

const PRECOMPRESSED_EXTENSIONS = new Set(['.woff2', '.woff', '.png'])

const STATIC_MISS_CODES: ReadonlySet<string | undefined> = new Set([
  'ENOENT',
  'EISDIR',
  'ENOTDIR',
])

/**
 * Vite asset paths carry a content hash and can be cached across shell reloads.
 * The Gateway keeps a copy of this predicate for its shareable-asset forwarding;
 * keep both aligned.
 */
const IMMUTABLE_ASSET_PATH = /^\/assets\/(?:(?:langs|fonts)\/)?[^/?%\\]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9.]+$/u

/** Precompressed variants held for one file generation of an immutable asset. */
export interface StaticBodyEntry {
  /** File signature the variants were built from; a changed file gets a fresh entry. */
  stamp: string
  body: PrecompressedBody
}

async function fileStamp(path: string): Promise<string> {
  const { dev, ino, size, mtimeNs, ctimeNs } = await stat(path, { bigint: true })
  return [dev, ino, size, mtimeNs, ctimeNs].join(':')
}

/** Optional encoding inputs for immutable asset responses. */
export interface StaticServeOptions {
  /** The request's `accept-encoding` header value; omission serves identity. */
  acceptEncoding?: string | string[] | undefined
  /** Owner-held variant cache keyed by resolved file path. */
  bodies: Map<string, StaticBodyEntry>
  /** Reports a failed background encoding; the dropped variant leaves identity served. */
  onEncodingError: (error: unknown) => void
}

/**
 * Serve one GET/HEAD static request from the dist root.
 * @param pathname - decoded URL pathname of the request.
 * @param res - the node:http response to write.
 * @param distRoot - absolute dist root directory (resolved by the caller).
 * @param distIndex - absolute path of index.html inside distRoot.
 * @param authorizeIndex - authenticates an index response before its bytes are read.
 * @param renderIndex - produces the index.html body (structured injection
 * rendering) for the dist root and configured index path.
 * @param options - immutable-asset encoding inputs; without them every file
 * response ships identity bytes.
 */
export async function serveStatic(
  pathname: string, res: ServerResponse, distRoot: string, distIndex: string,
  authorizeIndex: () => boolean,
  renderIndex: () => Promise<string>,
  options?: StaticServeOptions,
): Promise<void> {
  const target = resolve(normalize(join(distRoot, pathname)))
  let index = target === distRoot || target === distIndex
  // Traversal rejection: the target must be distRoot itself (`/`) or stay under
  // it. `sep`, not '/': resolve() emits backslash paths on Windows, where a '/'
  // suffix would reject every legitimate subpath as traversal.
  if (target !== distRoot && !target.startsWith(distRoot + sep)) {
    res.writeHead(403)
    res.end()
    return
  }
  const isImmutable = IMMUTABLE_ASSET_PATH.test(pathname)
  const ext = extname(target)
  const precompressed = PRECOMPRESSED_EXTENSIONS.has(ext)
  let body: string | Buffer | undefined
  let type: string
  let variant: { coding: 'br' | 'gzip'; body: Promise<Buffer> } | undefined
  try {
    if (!index && target.normalize('NFC').toLowerCase() === distIndex.normalize('NFC').toLowerCase()) {
      const [requested, entry] = await Promise.all([stat(target, { bigint: true }), stat(distIndex, { bigint: true })])
      index = requested.dev === entry.dev && requested.ino !== 0n && requested.ino === entry.ino
    }
    if (index) {
      if (!authorizeIndex()) return
      body = await renderIndex()
      type = HTML_MIME
    } else {
      type = MIME[ext] ?? 'application/octet-stream'
      if (isImmutable && !precompressed && options !== undefined) {
        const stamp = await fileStamp(target)
        let entry = options.bodies.get(target)
        if (entry?.stamp !== stamp) {
          entry = { stamp, body: precompressBody(() => readFile(target), options.onEncodingError) }
          options.bodies.set(target, entry)
        }
        variant = selectVariant(entry.body, options.acceptEncoding)
        if (variant === undefined) {
          try {
            body = await entry.body.identity()
          } catch (error) {
            if (options.bodies.get(target) === entry) options.bodies.delete(target)
            throw error
          }
        }
      } else {
        body = await readFile(target)
      }
    }
  } catch (error) {
    // Only absent or non-file targets are 404; other filesystem failures reach
    // the webserver's request-failure handling.
    if (!STATIC_MISS_CODES.has((error as NodeJS.ErrnoException).code)) throw error
    res.writeHead(404)
    res.end()
    return
  }
  res.writeHead(200, {
    'content-type': type,
    ...(index ? { 'cache-control': 'no-store', 'content-security-policy': "frame-ancestors 'none'" } : isImmutable
      ? {
        'cache-control': 'public, max-age=31536000, immutable',
        ...(precompressed ? {} : { vary: 'accept-encoding' }),
        ...(variant === undefined ? {} : { 'content-encoding': variant.coding }),
      }
      : {}),
  })
  res.end(variant === undefined ? body : await variant.body)
}

/**
 * Claim the webserver fallback seat and serve the dist.
 * @param ctx - plugin context carrying the webServer service.
 * @param config - validated {@link Config}.
 */
export function apply(ctx: Context, config: Config): void {
  const distIndex = config.distIndex
  const distRoot = dirname(distIndex)
  let cachedIndex: { stamp: string; html: Promise<string> } | undefined
  const readIndexTemplate = async (): Promise<string> => {
    const stamp = await fileStamp(distIndex)
    if (cachedIndex?.stamp !== stamp) cachedIndex = { stamp, html: readFile(distIndex, 'utf8') }
    const entry = cachedIndex
    try {
      return await entry.html
    } catch (error) {
      if (cachedIndex === entry) cachedIndex = undefined
      throw error
    }
  }
  // Insert after all index transforms so the base precedes every resource reference.
  const renderIndex = async (request: IncomingMessage): Promise<string> => {
    const rows = ctx.webServer.collectIndexInjections(request)
    const html = renderIndexInjections(await readIndexTemplate(), rows)
    const transformed = ctx.webServer.applyIndexTaps(html)
    let body = transformed
    if (html === transformed && rows.every(row => row.kind === 'global' || row.kind === 'script-preload'
      || row.kind === 'script-src' && row.placement === 'head'
      || row.kind === 'style' && row.role === 'theme-bootstrap'
      || row.kind === 'script' && (row.placement === 'head' && row.role === 'module-bootstrap'
        || row.placement === 'body' && row.role === 'theme-bootstrap'))) {
      const effects = JSON.stringify({
        globals: rows.flatMap(row => row.kind === 'global' ? [row.name] : []),
        scripts: rows.flatMap(row => row.kind === 'script-src' ? [row.src] : []),
      }).replaceAll('<', '\\u003c')
      body = body.replace(/<\/head>/i, () => '<script type="application/json" id="dsh-runtime-switch-sources">' + effects + '</script></head>')
    }
    return body.replace(/<head(?:\s[^>]*)?>/i, open => `${open}<base href="./">`)
  }
  const bodies = new Map<string, StaticBodyEntry>()
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Non-GET/HEAD without a matching named route is 405 (fallback-only
    // semantics: named routes own their method handling).
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405)
      res.end()
      return
    }
    /* v8 ignore next -- node:http always sets url on server requests */
    const url = new URL(req.url ?? '/', 'http://x')
    const rawPath = url.pathname
    if (req.method === 'GET' && rawPath === '/' && url.searchParams.get('dshBootstrap') === '1') {
      if (!ctx.connection.authorizeIndex(req, res)) return
      const rows = ctx.webServer.collectIndexInjections(req)
      const html = renderIndexInjections(await readIndexTemplate(), rows)
      const transformed = ctx.webServer.applyIndexTaps(html)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(transformed !== html ? { version: 1, kind: 'full-index' }
        : { version: 1, kind: 'injections', rows }))
      return
    }
    let path: string
    try { path = decodeURIComponent(rawPath) }
    catch {
      res.writeHead(400)
      res.end()
      return
    }
    if (path.includes('\0')) {
      res.writeHead(400)
      res.end()
      return
    }
    await serveStatic(
      path,
      res,
      distRoot,
      distIndex,
      () => ctx.connection.authorizeIndex(req, res),
      () => renderIndex(req),
      {
        acceptEncoding: req.headers['accept-encoding'],
        bodies,
        onEncodingError: (error: unknown) => {
          ctx.logger.warn(error instanceof Error ? error : new Error(String(error)))
        },
      },
    )
  }
  ctx.effect(function* () {
    const active = new Set<Promise<void>>()
    yield async () => { await Promise.allSettled(active) }
    yield ctx.webServer.registerFallback(async (req, res) => {
      const request = handle(req, res)
      active.add(request)
      try { await request } finally { active.delete(request) }
    })
  }, 'frontend-static: fallback seat')
}
