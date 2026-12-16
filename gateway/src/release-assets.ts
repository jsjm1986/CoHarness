/**
 * Center-local release static assets: the built web frontend dist is an
 * immutable release payload with identical bytes on every computer running
 * the same release, so the center answers byte-deterministic `/assets/*` and
 * `/favicon.svg` requests from its own copy instead of pinning one Runtime
 * (302) and proxying through the owning node — a remote hop that re-sends
 * multi-megabyte bundles over the slowest link and re-keys the browser cache
 * per Runtime. Runtime-installed plugin bundles, synthesized `/plugins`
 * responses, and the live `/plugins/events` channel stay on the runtime path.
 */
import { statSync, type BigIntStats } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, extname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import Negotiator from 'negotiator'
import { BROWSER_RELEASE_ASSET_CACHE_CONTROL, isImmutableRuntimeAssetRequest } from './runtime-request-path.ts'
import { brotliCompress, constants, gzip } from 'node:zlib'
import { sendCompressed } from './http-compression.ts'
import { TOP_LEVEL_FRAME_POLICY } from './html.ts'
import type { RuntimeId, RuntimeNodeId } from './runtime-catalog.ts'
import type { AccountThemePreferences } from './account-preferences.ts'

const brotli = promisify(brotliCompress)
const deflate = promisify(gzip)

/**
 * Served byte types. Mirrors `MIME` in `packages/host/frontend-static`, which
 * answers the same dist files on the runtime path — keep the tables aligned so
 * a given URL reports one media type whichever side serves it.
 */
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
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

/** Fonts and install icons already contain compressed payloads. */
const PRECOMPRESSED_EXTENSIONS = new Set(['.woff2', '.woff', '.png'])

const DEFERRED_INDEX_MARKER = '<!-- dsh-runtime-bootstrap -->'

/** Identity selected by the authenticated entry before it contacts the owning Runtime. */
export interface DeferredRuntimeIndex {
  readonly principalId: number
  readonly runtimeId: RuntimeId
  readonly nodeId: RuntimeNodeId
  readonly nodeName: string
  readonly scope: 'personal' | `project:${number}`
  readonly language: 'zh' | 'en'
  /** Optional account appearance and font preferences inlined to eliminate first-paint theme flash. */
  readonly theme?: AccountThemePreferences
}

const LIGHT_BOOT_BG = '#fff'
const DARK_BOOT_BG = '#151517'

function inlineDeferredTheme(html: string, theme: AccountThemePreferences): string {
  const light = `:root{color-scheme:light}body{background-color:${LIGHT_BOOT_BG};--dsh-boot-bg:${LIGHT_BOOT_BG}}`
  const dark = `:root{color-scheme:dark}body{background-color:${DARK_BOOT_BG};--dsh-boot-bg:${DARK_BOOT_BG}}`
  const css = theme.preference === 'light' ? light
    : theme.preference === 'dark' ? dark
      : `${light}@media(prefers-color-scheme:dark){${dark}}`
  const sizeLines = [
    ['--dsh-content-font-size', `${theme.fontSize}px`],
    ['--dsh-code-font-size', `${theme.codeFontSize}px`],
    ['--dsh-terminal-font-size', `${theme.terminalFontSize}px`],
  ].map(([name, value]) => `\n  document.body.style.setProperty(${JSON.stringify(name)},${JSON.stringify(value)})`).join('')
  const familyLines = ([
    ['--dsh-font-family-text', theme.textFontFamily],
    ['--dsh-font-family-code', theme.codeFontFamily],
    ['--dsh-font-family-terminal', theme.terminalFontFamily],
  ] as const).flatMap(([name, value]) => {
    const trimmed = value.trim()
    return trimmed === '' ? [] : [`\n  document.body.style.setProperty(${JSON.stringify(name)},${JSON.stringify(trimmed)})`]
  }).join('')
  const script = `(() => {
  const preference = ${JSON.stringify(theme.preference)}
  const systemDark = preference === 'system' && typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches
  document.documentElement.dataset.dsThemeSource = preference
  document.body.toggleAttribute('data-ds-dark-theme', preference === 'dark' || systemDark)${sizeLines}${familyLines}
})()`.replaceAll('<', '\\u003c')
  const withHead = html.replace(/<\/head>/i, match => `<style data-dsh-theme-boot>${css}</style>${match}`)
  return withHead.replace(/<body(?:\s[^>]*)?>/i, match => `${match}<script data-dsh-theme-boot>${script}</script>`)
}

/** Content codings the center can serve, mirroring `precompressed.ts` in `packages/host/webserver`. */
type Coding = 'br' | 'gzip'

/** Quality 5 + 512 KiB window gives near-q9 ratio with a fraction of CPU and native arena RSS. */
const BROTLI_QUALITY = 5
const BROTLI_LGWIN = 19
const GZIP_LEVEL = 1

function brotliOptions(): { params: Record<number, number> } {
  return { params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [constants.BROTLI_PARAM_LGWIN]: BROTLI_LGWIN } }
}

interface EncodedBody {
  readonly stamp: string
  readonly variants: Map<Coding, Buffer>
  readonly encoding: Map<Coding, Promise<Buffer | undefined>>
}

function fileStamp(info: BigIntStats): string {
  return [info.dev, info.ino, info.mtimeNs, info.ctimeNs, info.size].join(':')
}

/**
 * The release frontend dist, when this deployment carries a built one.
 * Managed releases and workspace checkouts keep it at `apps/web/dist`; a
 * pinned CLI install resolves through the runtime's own dependency chain
 * (`dsh` → `dsh-web-app` → `dsh-web-frontend`), so the center reads the exact
 * files the runtime's `frontend-static` would serve. `index.html` is the
 * payload marker `validate_release` requires.
 * @param cfg - repository root and spawn command of the runtime entry.
 * @returns the dist directory, or undefined for a deployment without the frontend payload.
 */
export function releaseAssetRoot(cfg: { dshRepoRoot: string; dshCommand: readonly string[] }): string | undefined {
  const builtDist = (dist: string): string | undefined => {
    try {
      return statSync(join(dist, 'index.html')).isFile() ? dist : undefined
    } catch {
      return undefined
    }
  }
  const direct = builtDist(join(cfg.dshRepoRoot, 'apps/web', 'dist'))
  if (direct !== undefined) return direct
  const script = cfg.dshCommand.find(arg => isAbsolute(arg) && /[\\/]bin\.[cm]?[jt]s$/u.test(arg))
  if (script === undefined) return undefined
  try {
    const webApp = createRequire(script).resolve('@deepseek-ai/dsh-web-app/package.json')
    const frontend = createRequire(webApp).resolve('@deepseek-ai/dsh-web-frontend/package.json')
    return builtDist(join(dirname(frontend), 'dist'))
  } catch {
    return undefined
  }
}

/**
 * Serves one release's frontend dist at the center. Compression variants are
 * scheduled once per file generation on the first `GET`, held in memory, and
 * rebuilt when the file's mtime or size changes.
 */
export class ReleaseAssets {
  private readonly bodies = new Map<string, EncodedBody>()
  private cachedIndexTemplate?: { stamp: string; html: string }
  private readonly warming: Promise<void>
  private readonly encodings = new Set<Promise<Buffer | undefined>>()
  private closing?: Promise<void>
  /** Canonical absolute dist root; request targets must stay inside it. */
  readonly root: string

  /**
   * @param root - absolute path of the release `dist` directory; the
   * constructor does not require it to exist so a missing payload degrades to
   * per-request misses (the runtime path answers instead).
   */
  constructor(root: string) {
    this.root = resolve(root)
    this.warming = this.prewarm()
  }

  /** Pre-compress top-level release JS/CSS assets sequentially at startup to avoid libuv native arena spikes. */
  private prewarm(): Promise<void> {
    const assetsDir = join(this.root, 'assets')
    return readdir(assetsDir, { withFileTypes: true }).then(async (entries) => {
      for (const item of entries) {
        if (this.closing !== undefined) return
        if (!item.isFile()) continue
        const ext = extname(item.name)
        if (ext !== '.js' && ext !== '.css') continue
        const target = resolve(join(assetsDir, item.name))
        if (!target.startsWith(this.root + sep)) continue
        let info: BigIntStats
        try { info = statSync(target, { bigint: true }) } catch { continue }
        const entry = this.fileEntry(target, fileStamp(info))
        if (entry.encoding.size > 0 || entry.variants.size > 0) continue
        let body: Buffer
        try { body = await readFile(target) } catch { continue }
        if (this.bodies.get(target) !== entry) continue
        await this.encode(target, entry, 'br', body)
        await this.encode(target, entry, 'gzip', body)
      }
    }, () => { /* Absent or unreadable release dist degrades cleanly to on-demand reads. */ })
  }

  /**
   * Open the configured release dist, if any.
   * @param cfg - repository root and spawn command of the runtime entry.
   * @returns a server for the release dist, or undefined when this deployment carries no built frontend.
   */
  static forConfig(cfg: { dshRepoRoot: string; dshCommand: readonly string[] }): ReleaseAssets | undefined {
    const root = releaseAssetRoot(cfg)
    return root === undefined ? undefined : new ReleaseAssets(root)
  }

  /**
   * Serve the release shell without waiting for the selected Runtime's plugins.
   * @param res - authenticated browser response.
   * @param selection - exact account and placement for this browser document.
   * @param req - optional browser request used to negotiate Brotli/gzip compression.
   * @returns false when the installed frontend lacks deferred boot support.
   */
  async serveDeferredIndex(res: ServerResponse, selection: DeferredRuntimeIndex, req?: IncomingMessage): Promise<boolean> {
    if (this.closing !== undefined) return false
    const indexPath = join(this.root, 'index.html')
    let stamp: string
    try { stamp = fileStamp(statSync(indexPath, { bigint: true })) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
    let template: string
    if (this.cachedIndexTemplate?.stamp === stamp) {
      template = this.cachedIndexTemplate.html
    } else {
      try { template = await readFile(indexPath, 'utf8') } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
      this.cachedIndexTemplate = { stamp, html: template }
    }
    if (!template.includes(DEFERRED_INDEX_MARKER)) return false
    const { theme, ...bootstrap } = selection
    const encoded = JSON.stringify({ version: 1, ...bootstrap }).replaceAll('<', '\\u003c')
    let html = template.replace(DEFERRED_INDEX_MARKER, () =>
      `<script type="application/json" id="dsh-runtime-bootstrap">${encoded}</script>`)
    if (theme !== undefined) html = inlineDeferredTheme(html, theme)
    const headers = { 'cache-control': 'no-store', 'content-security-policy': TOP_LEVEL_FRAME_POLICY }
    if (req !== undefined) {
      await sendCompressed(req, res, 200, html, 'text/html; charset=utf-8', headers)
      return true
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers })
    res.end(html)
    return true
  }

  private fileEntry(target: string, stamp: string): EncodedBody {
    const current = this.bodies.get(target)
    if (current?.stamp === stamp) return current
    const entry: EncodedBody = { stamp, variants: new Map(), encoding: new Map() }
    this.bodies.set(target, entry)
    return entry
  }

  private encode(target: string, entry: EncodedBody, coding: Coding, body: Buffer): Promise<Buffer | undefined> {
    if (this.closing !== undefined) return Promise.resolve(undefined)
    const ready = entry.variants.get(coding)
    if (ready !== undefined) return Promise.resolve(ready)
    const pending = entry.encoding.get(coding)
    if (pending !== undefined) return pending
    const encoding = (coding === 'br' ? brotli(body, brotliOptions()) : deflate(body, { level: GZIP_LEVEL })).then(
      encoded => { entry.variants.set(coding, encoded); return encoded },
      (error: unknown) => { console.error(`[gateway] release asset ${coding} encoding failed for ${target}:`, error); return undefined },
    ).finally(() => { entry.encoding.delete(coding); this.encodings.delete(encoding) })
    this.encodings.add(encoding)
    entry.encoding.set(coding, encoding)
    return encoding
  }

  /**
   * Answer one GET/HEAD request for a file under the dist root.
   * @param req - the authenticated browser request; only `accept-encoding` is read.
   * @param res - written on a served hit.
   * @param pathname - already-parsed (still percent-encoded) URL pathname.
   * @returns true when a response was written; false for non-GET/HEAD, a
   * malformed or escaping path, or a file absent from this release — the
   * caller then leaves the request on the normal runtime path.
   */
  async serve(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (this.closing !== undefined) return false
    const method = req.method ?? 'GET'
    if (method !== 'GET' && method !== 'HEAD') return false
    let decoded: string
    try {
      decoded = decodeURIComponent(pathname)
    } catch {
      return false
    }
    const target = resolve(normalize(join(this.root, decoded)))
    if (!target.startsWith(this.root + sep)) return false
    let info: BigIntStats
    try { info = statSync(target, { bigint: true }) } catch { return false }
    if (!info.isFile()) return false
    const ext = extname(target)
    const precompressed = PRECOMPRESSED_EXTENSIONS.has(ext)
    const headers: Record<string, string> = {
      'content-type': TYPES[ext] ?? 'application/octet-stream',
      ...(precompressed ? {} : { vary: 'accept-encoding' }),
      ...(isImmutableRuntimeAssetRequest(method, pathname) ? { 'cache-control': BROWSER_RELEASE_ASSET_CACHE_CONTROL } : {}),
    }
    const entry = precompressed ? undefined : this.fileEntry(target, fileStamp(info))
    const codings = new Negotiator(req).encodings(precompressed ? ['identity'] : ['br', 'gzip', 'identity'])
    const send = (body: Buffer, coding?: Coding) => {
      res.writeHead(200, { ...headers, 'content-length': String(body.byteLength), ...(coding ? { 'content-encoding': coding } : {}) })
      res.end(method === 'HEAD' ? undefined : body)
      return true
    }
    for (const coding of codings) {
      if (coding === 'identity') break
      const ready = entry?.variants.get(coding as Coding)
      if (ready !== undefined) return send(ready, coding as Coding)
    }
    if (codings.includes('identity') && method === 'HEAD') {
      res.writeHead(200, { ...headers, 'content-length': String(info.size) })
      res.end()
      return true
    }
    if (codings.length !== 0) {
      let body: Buffer
      try { body = await readFile(target) } catch { return false }
      if (entry !== undefined) {
        const pending = { br: this.encode(target, entry, 'br', body), gzip: this.encode(target, entry, 'gzip', body) }
        if (!codings.includes('identity')) {
          for (const coding of codings as Coding[]) {
            const encoded = await pending[coding]
            if (encoded !== undefined) return send(encoded, coding)
          }
        }
      }
      if (codings.includes('identity')) return send(body)
    }
    res.writeHead(406, { vary: 'accept-encoding' })
    res.end()
    return true
  }

  /** Stop warming the release and join all submitted compression. @returns completion of owned asset work. */
  close(): Promise<void> {
    return this.closing ??= Promise.all([this.warming, ...this.encodings]).then(() => {
      this.bodies.clear()
      this.cachedIndexTemplate = undefined
    })
  }
}
