/**
 * REAL-composition coverage: a test-only cordis.yml booted through the
 * vendored Loader mounts the webserver and frontend-static rows, and every
 * assertion observes the served HTTP surface — asset serving, explicit index
 * entry points with index taps, 404 misses, traversal rejection, 405 on non-
 * GET/HEAD, and seat release on fiber disposal (HMR safety).
 */

import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import HttpServer from '@deepseek-ai/dsh-host-webserver'
import * as FrontendStatic from '../src/index.ts'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** Write a dist fixture and the authenticated Web rows, then boot them through the real Loader. */
async function loadComposition(): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-frontend-static-'))
  const dist = join(root, 'dist')
  await mkdir(dist)
  const distIndex = join(dist, 'index.html')
  await writeFile(distIndex, '<head></head><body>shell</body>')
  await writeFile(join(dist, 'app.js'), 'export {}')
  await mkdir(join(dist, 'assets'))
  await writeFile(join(dist, 'assets', 'app-12345678.js'), 'export const hashed = true')
  await writeFile(join(dist, 'assets', 'app-192-abcd1234.png'), 'TILE')
  await writeFile(join(dist, 'blob.bin'), 'BLOB')
  await writeFile(join(dist, 'manifest.webmanifest'), '{}')
  await mkdir(join(dist, 'empty'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-credentials-local'",
    '  config:',
    `    path: '${join(root, '.credentials.yaml')}'`,
    '    watch: false',
    "- name: '@deepseek-ai/dsh-host-webserver'",
    '  config:',
    "    host: '127.0.0.1'",
    '    port: 0',
    "- name: '@deepseek-ai/dsh-client-connection'",
    '- id: frontend',
    "  name: '@deepseek-ai/dsh-host-frontend-static'",
    '  config:',
    `    distIndex: '${distIndex}'`,
    '',
  ].join('\n'))

  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-credentials-local', LocalCredentials],
    ['@deepseek-ai/dsh-host-webserver', HttpServer],
    ['@deepseek-ai/dsh-client-connection', Connection],
    ['@deepseek-ai/dsh-host-frontend-static', FrontendStatic],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  return context
}

/** GET (by default) one path against the running server; returns status, content-type, and the body. */
async function request(
  port: number | undefined,
  path: string, init?: RequestInit,
): Promise<{ status: number; type: string | null; body: string }> {
  if (port === undefined) throw new Error('frontend-static test: the listener has not bound a port')
  const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, init)
  return {
    status: response.status,
    type: response.headers.get('content-type'),
    body: await response.text(),
  }
}

describe('real Loader composition', () => {
  it('serves explicit index entries and files while preserving HTTP error semantics', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const unloaded = [...loaded.loader.entries()]
      .filter(entry => entry.fiber === undefined && !entry.disabled)
      .map(entry => entry.options.name)
    expect(unloaded).toEqual([])
    const server = loaded.webServer
    const port = server.port
    const launchUrl = loaded.connection.authenticatedUrl(`http://127.0.0.1:${String(port)}`)
    const exchange = await fetch(launchUrl, { redirect: 'manual' })
    expect(exchange.status).toBe(303)
    expect(exchange.headers.get('location')).toBe('./')
    const setCookie = exchange.headers.get('set-cookie')
    if (setCookie === null) throw new Error('authenticated frontend did not set a cookie')
    const cookie = setCookie.split(';', 1)[0]!
    const authenticated = (init?: RequestInit): RequestInit => {
      const headers = new Headers(init?.headers)
      headers.set('cookie', cookie)
      return { ...init, headers }
    }

    expect(await request(port, '/')).toMatchObject({
      status: 401,
      type: 'text/plain; charset=utf-8',
      body: 'dsh web authentication required; reopen the URL printed by dsh web.\n',
    })

    const shellHead = await fetch(new URL('/', launchUrl), authenticated({ method: 'HEAD' }))
    expect(shellHead.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
    // Real assets with their MIME types; a live rebuild is served on the next read.
    // Hashed `/assets/` payloads carry the immutable cache contract.
    const hashed = await fetch(`http://127.0.0.1:${String(port)}/assets/app-12345678.js`)
    expect(hashed.status).toBe(200)
    expect(hashed.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(hashed.headers.get('vary')).toBe('accept-encoding')
    await hashed.text()

    const fontDir = join(root!, 'dist/assets/fonts')
    await mkdir(fontDir)
    await writeFile(join(fontDir, 'mono-1234abcd.woff2'), 'font')
    const font = await fetch(new URL('/assets/fonts/mono-1234abcd.woff2', launchUrl), { headers: { 'accept-encoding': 'br' } })
    expect(font.headers.get('cache-control')).toContain('immutable')
    expect(font.headers.get('content-encoding')).toBeNull()
    expect(font.headers.get('vary')).toBeNull()
    expect(await font.text()).toBe('font')

    // The first read schedules Brotli and gzip variants in the background;
    // once settled, Brotli wins among the accepted codings.
    const assetUrl = `http://127.0.0.1:${String(port)}/assets/app-12345678.js`
    await expect.poll(async () => (
      (await fetch(assetUrl, { headers: { 'accept-encoding': 'br' } })).headers.get('content-encoding')
    )).toBe('br')
    const brotli = await fetch(assetUrl, { headers: { 'accept-encoding': 'gzip, br' } })
    expect(brotli.headers.get('content-encoding')).toBe('br')
    expect(await brotli.text()).toBe('export const hashed = true')
    const gzip = await fetch(assetUrl, { headers: { 'accept-encoding': 'gzip' } })
    expect(gzip.headers.get('content-encoding')).toBe('gzip')
    expect(await gzip.text()).toBe('export const hashed = true')
    expect(await request(port, '/app.js')).toMatchObject({ status: 200, type: 'text/javascript; charset=utf-8', body: 'export {}' })
    const icon = await fetch(`http://127.0.0.1:${String(port)}/assets/app-192-abcd1234.png`, { headers: { 'accept-encoding': 'br' } })
    expect(icon.status).toBe(200)
    expect(icon.headers.get('content-type')).toBe('image/png')
    expect(icon.headers.get('content-encoding')).toBeNull()
    expect(await icon.text()).toBe('TILE')
    expect(await request(port, '/manifest.webmanifest')).toMatchObject({
      status: 200,
      type: 'application/manifest+json',
      body: '{}',
    })
    expect(await request(port, '/app.js', { method: 'HEAD' })).toEqual({
      status: 200,
      type: 'text/javascript; charset=utf-8',
      body: '',
    })
    await writeFile(join(root!, 'dist', 'app.js'), 'export const rebuilt = true')
    expect(await request(port, '/app.js')).toMatchObject({ status: 200, body: 'export const rebuilt = true' })

    // Unknown extension ships as octet-stream.
    expect(await request(port, '/blob.bin')).toMatchObject({ status: 200, type: 'application/octet-stream', body: 'BLOB' })

    // Only the root and index path render index.html through registered taps.
    const untap = server.tapIndex(html => html.replace('<head>', '<head><script>window.__T__=1</script>'))
    // A plugin row stands in for the Host's plugin-resource rows: the base the
    // shell inserts must precede it, not merely exist.
    const offRows = loaded.on('webserver/index-inject', (rows) => {
      rows.push({ kind: 'script-preload', src: 'plugins/boot.js' })
    })
    expect(await request(port, '/?dshBootstrap=1', authenticated())).toMatchObject({
      status: 200, type: 'application/json; charset=utf-8', body: '{"version":1,"kind":"full-index"}',
    })
    for (const path of ['/', '/index.html', '/?view=test', '/?fixture']) {
      const got = await request(port, path, authenticated())
      expect(got.status).toBe(200)
      expect(got.type).toBe('text/html; charset=utf-8')
      expect(got.body).toContain('__T__')
      expect(got.body).toContain('shell')
      // The served document carries the entry-directory base exactly once, and
      // it precedes every injected row and tap markup, so the shell's
      // app-owned routes and the Host's resource rows resolve under one mount.
      expect(got.body.match(/<base\b/g)).toHaveLength(1)
      const base = got.body.indexOf('<base href="./">')
      expect(base).toBeLessThan(got.body.indexOf('<link rel="preload" as="script" href="plugins/boot.js">'))
      expect(base).toBeLessThan(got.body.indexOf('<script>window.__T__=1</script>'))
    }
    offRows()
    expect(await request(port, '/', authenticated({ method: 'HEAD' }))).toEqual({
      status: 200,
      type: 'text/html; charset=utf-8',
      body: '',
    })
    expect((await request(port, '/', authenticated())).body).not.toContain('dsh-runtime-switch-sources')
    untap()
    // Default theme-bootstrap rows preserve SPA switch eligibility; untagged style/script rows do not.
    const offTheme = loaded.on('webserver/index-inject', (rows) => {
      rows.push(
        { kind: 'style', role: 'theme-bootstrap', text: ':root{color-scheme:dark}' },
        { kind: 'script', placement: 'body', role: 'theme-bootstrap', text: 'document.documentElement.dataset.dsThemeSource="dark"' },
      )
    })
    const withTheme = await request(port, '/', authenticated())
    expect(withTheme.body).toContain('dsh-runtime-switch-sources')
    expect(withTheme.body).toContain('<style data-dsh-theme-boot>')
    expect(withTheme.body).toContain('<script data-dsh-theme-boot>')
    offTheme()
    const offCustomStyle = loaded.on('webserver/index-inject', (rows) => {
      rows.push({ kind: 'style', text: 'body{margin:0}' })
    })
    expect((await request(port, '/', authenticated())).body).not.toContain('dsh-runtime-switch-sources')
    offCustomStyle()
    expect((await request(port, '/', authenticated())).body).toContain('dsh-runtime-switch-sources')
    expect((await request(port, '/', authenticated())).body).not.toContain('__T__')
    const boot = await request(port, '/?dshBootstrap=1', authenticated())
    expect(boot).toMatchObject({ status: 200, type: 'application/json; charset=utf-8' })
    const injection = JSON.parse(boot.body) as { version: number; kind: string; rows: { kind: string; name: string }[] }
    expect(injection).toMatchObject({ version: 1, kind: 'injections' })
    expect(injection.rows.some(row => row.kind === 'global' && row.name === '__DSH_CONNECTION_RECOVERY__')).toBe(true)

    const index = join(root!, 'dist/index.html')
    const replacement = join(root!, 'dist/replacement.html')
    const fixed = new Date('2020-01-01T00:00:00Z')
    await utimes(index, fixed, fixed)
    expect((await request(port, '/', authenticated())).body).toContain('shell')
    await writeFile(replacement, '<head></head><body>fresh</body>')
    await utimes(replacement, fixed, fixed)
    await rename(replacement, index)
    expect((await request(port, '/', authenticated())).body).toContain('fresh')

    // A missing configured index follows the same empty-404 contract for both
    // of its public entry paths and for both supported methods.
    await rm(join(root!, 'dist', 'index.html'))
    for (const path of ['/', '/index.html']) {
      const get = await request(port, path, authenticated())
      const head = await request(port, path, authenticated({ method: 'HEAD' }))
      expect(get).toEqual({ status: 404, type: null, body: '' })
      expect(head).toEqual(get)
    }

    // Ordinary unknown paths and static-resource misses are empty 404s for
    // both GET and HEAD; neither class can be mistaken for the HTML shell.
    const ordinaryMisses = ['/no/such/route', '/empty', '/app.js/child']
    const assetMisses = [
      '/missing.js',
      '/missing.css',
      '/missing.mjs',
      '/missing.js.map',
      '/missing.webmanifest',
      '/missing.manifest',
    ]
    for (const path of [...ordinaryMisses, ...assetMisses]) {
      const get = await request(port, path)
      const head = await request(port, path, { method: 'HEAD' })
      expect(get).toEqual({ status: 404, type: null, body: '' })
      expect(head).toEqual(get)
    }
    expect(await request(port, '/api/no/such/route', authenticated())).toEqual({
      status: 404,
      type: 'text/plain;charset=UTF-8',
      body: 'not found',
    })

    // Traversal outside the dist root is 403, non-GET/HEAD is 405, and a
    // malformed filesystem target still reaches the webserver's 400 guard.
    expect((await request(port, '/..%2f..%2fetc%2fpasswd')).status).toBe(403)
    expect((await request(port, '/app.js', { method: 'POST' })).status).toBe(405)
    expect((await request(port, '/bad%00path')).status).toBe(400)

    // HMR safety: disposing the frontend row releases the fallback seat (the
    // unclaimed webserver answers 404) and the seat is claimable again.
    const frontendEntry = [...loaded.loader.entries()].find(e => e.options.id === 'frontend')
    expect(frontendEntry).toBeDefined()
    await frontendEntry!.fiber?.dispose()
    expect((await request(port, '/no/such/route')).status).toBe(404)
    expect(() => server.registerFallback(() => {})).not.toThrow()
  })
})
