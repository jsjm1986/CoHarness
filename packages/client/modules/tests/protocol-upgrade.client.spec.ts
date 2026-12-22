// @vitest-environment jsdom
/** Tests for upstream Client plugin protocol additions: /client seed resolution, chunk deps, provides, and package assets. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ClientModuleRegistry from '../src/index.ts'
import {
  apply,
  createClientModuleSystem,
  parseBootManifest,
  type ClientBundleRegistration,
  type ClientModuleLoaderTarget,
  type DshWindow,
} from '../src/client/index.ts'

const MODULES_ID = '@deepseek-ai/dsh-client-modules'
const win = globalThis as DshWindow
const tempDirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  delete win.__ModuleLoader__
  for (const el of document.querySelectorAll('style, script')) el.remove()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function comboUrl(ids: readonly string[], rev = '0'): string {
  return `plugins/combo.js??${ids.map(id => `${id}/client.js`).join(',')}&rev=${rev}`
}

function makeTarget(pending: ClientBundleRegistration[] = []): ClientModuleLoaderTarget {
  const pendingQueue = [...pending]
  const target: ClientModuleLoaderTarget = {
    mode: 'queue',
    pendingQueue,
    load: (registration) => { pendingQueue.push(registration) },
    create: options => createClientModuleSystem(target, {
      id: MODULES_ID,
      exports: { apply, createClientModuleSystem },
    }, options),
  }
  win.__ModuleLoader__ = target
  return target
}

function bootGraph(
  entries: { id: string; rev?: string; immediately?: boolean; external?: string[]; inject?: string[]; chunks?: Record<string, string> }[],
  release?: { version: string; commit: string },
) {
  const full = [
    { id: MODULES_ID, url: comboUrl([MODULES_ID], 'boot'), rev: 'boot', immediately: true },
    ...entries.map(entry => ({
      id: entry.id,
      url: comboUrl([entry.id], entry.rev ?? '0'),
      rev: entry.rev ?? '0',
      ...(entry.immediately === true ? { immediately: true } : {}),
      ...(entry.external === undefined ? {} : { external: entry.external }),
      ...(entry.inject === undefined ? {} : { inject: entry.inject }),
      ...(entry.chunks === undefined ? {} : { chunks: entry.chunks }),
    })),
  ]
  return {
    rev: 'graph-rev',
    ...(release === undefined ? {} : { release }),
    entries: full,
    batches: [
      { phase: 'bootstrap' as const, url: comboUrl([MODULES_ID], 'boot'), rev: 'boot', entries: [MODULES_ID] },
      ...(entries.length === 0 ? [] : [{
        phase: 'application' as const,
        url: comboUrl(entries.map(entry => entry.id), 'app'),
        rev: 'app',
        entries: entries.map(entry => entry.id),
      }]),
    ],
  }
}

describe('ClientModuleSystem protocol additions', () => {
  it('resolves <platform>/client against seeded platform modules in require, import, and arriveGraphRow', async () => {
    const primitives = { Button: 'seeded-button' }
    const slots = { SlotCore: 'seeded-slots' }
    const target = makeTarget()
    const scripts = new Map<string, () => void>([
      [comboUrl(['upstream-plugin'], 'app'), () => {
        target.load({
          id: 'upstream-plugin',
          factory: req => ({
            primitives: req('@deepseek-ai/dsh-client-ui-primitives/client'),
            slots: req('@deepseek-ai/dsh-client-ui-slots/client'),
          }),
        })
      }],
    ])
    const system = target.create({
      boot: bootGraph([{
        id: 'upstream-plugin',
        external: ['@deepseek-ai/dsh-client-ui-primitives/client'],
      }]),
      staticModules: {
        '@deepseek-ai/dsh-client-ui-primitives': primitives,
        '@deepseek-ai/dsh-client-ui-slots': slots,
      },
      loadBundle: async (url) => { scripts.get(url)?.() },
    })

    expect(await system.import('@deepseek-ai/dsh-client-ui-primitives/client')).toBe(primitives)
    expect(await system.import('upstream-plugin')).toEqual({ primitives, slots })
  })

  it('arrives transitive chunk deps before entry materialization and serves synchronous chunk requires', async () => {
    const target = makeTarget()
    const fetched: string[] = []
    const system = target.create({
      boot: bootGraph([{ id: 'pkg' }]),
      staticModules: {},
      loadBundle: async (url) => {
        fetched.push(url)
        if (url === comboUrl(['pkg'], 'app')) {
          target.load({
            id: 'pkg',
            deps: ['./client.shared.js'],
            factory: req => ({
              value: (req('./client.shared.js') as { total: number }).total,
              loadLazy: () => req.async('./client.lazy.js', { deps: ['./client.hint.js', './client.ignored.js'] }),
              loadBad: () => req('./client.missing.js'),
              loadInvalid: () => req('./not-a-chunk.js'),
            }),
          })
        } else if (url === 'plugins/pkg/client.shared.js?rev=0') {
          target.load({
            id: 'pkg',
            chunk: 'client.shared.js',
            deps: ['./client.leaf.js'],
            factory: req => ({ total: (req('./client.leaf.js') as { base: number }).base + 1 }),
          })
        } else if (url === 'plugins/pkg/client.leaf.js?rev=0') {
          target.load({
            id: 'pkg',
            chunk: 'client.leaf.js',
            factory: () => ({ base: 41 }),
          })
        } else if (url === 'plugins/pkg/client.lazy.js?rev=0') {
          target.load({
            id: 'pkg',
            chunk: 'client.lazy.js',
            deps: ['./client.hint.js'],
            factory: req => ({ hint: (req('./client.hint.js') as { ok: boolean }).ok }),
          })
        } else if (url === 'plugins/pkg/client.hint.js?rev=0') {
          target.load({
            id: 'pkg',
            chunk: 'client.hint.js',
            factory: () => ({ ok: true }),
          })
        } else if (url === 'plugins/pkg/client.ignored.js?rev=0') {
          throw new Error('optional hint unavailable')
        }
      },
    })

    const exports = await system.import('pkg') as {
      value: number
      loadLazy: () => Promise<{ hint: boolean }>
      loadBad: () => unknown
      loadInvalid: () => unknown
    }
    expect(exports.value).toBe(42)
    expect(await exports.loadLazy()).toEqual({ hint: true })
    expect(() => exports.loadBad()).toThrow('required chunk client.missing.js before it was registered')
    expect(() => exports.loadInvalid()).toThrow('invalid relative chunk request')
    expect(fetched).toContain('plugins/pkg/client.leaf.js?rev=0')
    expect(fetched).toContain('plugins/pkg/client.hint.js?rev=0')
  })

  it('rejects malformed deps and reports chunk dependency failure chains', async () => {
    const target = makeTarget()
    const system = target.create({
      boot: bootGraph([{ id: 'broken' }]),
      staticModules: {},
      loadBundle: async (url) => {
        if (url === comboUrl(['broken'], 'app')) {
          target.load({ id: 'broken', deps: ['./client.fail.js'], factory: () => ({}) })
        } else if (url === 'plugins/broken/client.fail.js?rev=0') {
          throw new Error('chunk 404')
        }
      },
    })

    expect(() => { target.load({ id: 'other', deps: ['bad.js'], factory: () => ({}) }) })
      .toThrow('invalid chunk dependency "bad.js"')
    await expect(system.import('broken')).rejects.toThrow('chunk 404')
  })

  it('restarts entry arrival when invalidated mid-dep download and handles concurrent chunk arrivals', async () => {
    const target = makeTarget()
    let rev = '0'
    let releaseFirstChunk: (() => void) | undefined
    const firstChunkBlocked = new Promise<void>((resolve) => { releaseFirstChunk = resolve })
    let sawFirst = false
    const system = target.create({
      boot: bootGraph([{ id: 'reloaded' }]),
      staticModules: {},
      loadBundle: async (url) => {
        if (url === comboUrl(['reloaded'], 'app') || url === comboUrl(['reloaded'], '1')) {
          target.load({
            id: 'reloaded',
            deps: ['./client.dep.js'],
            factory: req => ({ dep: (req('./client.dep.js') as { rev: string }).rev }),
          })
        } else if (url === 'plugins/reloaded/client.dep.js?rev=0') {
          sawFirst = true
          await firstChunkBlocked
          target.load({ id: 'reloaded', chunk: 'client.dep.js', factory: () => ({ rev: '0' }) })
        } else if (url === 'plugins/reloaded/client.dep.js?rev=1') {
          target.load({ id: 'reloaded', chunk: 'client.dep.js', factory: () => ({ rev: '1' }) })
        }
      },
    })

    const loading = system.import('reloaded')
    await vi.waitFor(() => { expect(sawFirst).toBe(true) })
    rev = '1'
    system.invalidate('reloaded', rev)
    releaseFirstChunk?.()
    expect(await loading).toEqual({ dep: '1' })
  })

  it('supports provides on immediately rows, rejects invalid providers/collisions, and cleans up on invalidate and rebind', async () => {
    const target = makeTarget()
    const release = { version: '0.3.0', commit: 'abc' }
    const system = target.create({
      boot: bootGraph([
        { id: 'runtime', immediately: true },
        { id: 'consumer', external: ['@deepseek-ai/dsh-client-store'] },
      ], release),
      staticModules: { seeded: { seeded: true } },
      loadBundle: async (url) => {
        if (url === comboUrl(['runtime', 'consumer'], 'app') || url === comboUrl(['runtime'], '1')) {
          target.load({
            id: 'runtime',
            factory: () => ({ createSnapshotStore: 'store-fn' }),
            provides: {
              '@deepseek-ai/dsh-client-store': req => req('runtime') as Record<string, unknown>,
            },
          })
          if (url === comboUrl(['runtime', 'consumer'], 'app')) {
            target.load({
              id: 'consumer',
              factory: req => ({ store: req('@deepseek-ai/dsh-client-store') }),
            })
          }
        }
      },
    })

    await system.prefetch('runtime')
    expect(await system.import('@deepseek-ai/dsh-client-store')).toEqual({ createSnapshotStore: 'store-fn' })
    await expect(system.import('@deepseek-ai/dsh-client-store/client')).rejects.toThrow('cannot resolve')
    expect(await system.import('consumer')).toEqual({ store: { createSnapshotStore: 'store-fn' } })

    expect(() => { target.load({ id: '@deepseek-ai/dsh-client-store', factory: () => ({}) }) })
      .toThrow('already provides that id')
    expect(() => { target.load({ id: 'non-immediate', factory: () => ({}), provides: { x: () => ({}) } }) })
      .toThrow('cannot provide module ids')
    expect(() => { target.load({ id: 'runtime', chunk: 'client.extra.js', factory: () => ({}), provides: { x: () => ({}) } }) })
      .toThrow('cannot provide module ids')

    // Rebinding with a new runtime revision invalidates both the provided module and its consumer.
    const nextManifest = parseBootManifest(bootGraph([
      { id: 'runtime', rev: '1', immediately: true },
      { id: 'consumer', rev: '0', external: ['@deepseek-ai/dsh-client-store'] },
    ], release))
    system.rebindManifest(nextManifest)
    expect(system.loadCache.has('@deepseek-ai/dsh-client-store')).toBe(false)
    expect(system.loadCache.has('consumer')).toBe(false)

    // Invalidate drops provided entries cleanly; re-registering detects seed/graph collisions.
    system.invalidate('runtime')
    expect(() => { target.load({ id: 'runtime', factory: () => ({}), provides: { seeded: () => ({}) } }) })
      .toThrow('already names a registered module or a boot graph row')
  })
})

describe('ClientModuleRegistry package-asset HTTP route', () => {
  it('serves exported package assets over HTTP and fetchBundle with ETag, CSP, and 404 containment', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-client-assets-'))
    tempDirs.push(dir)
    const pkgDir = join(dir, 'node_modules', '@example', 'asset-plugin')
    mkdirSync(join(pkgDir, 'lib', 'assets', 'icons'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      name: '@example/asset-plugin',
      version: '1.0.0',
      type: 'module',
      exports: {
        '.': './index.mjs',
        './client': './lib/client.js',
        './assets/*': './lib/assets/*',
      },
      dsh: { client: { platform: 'web', inject: [] } },
    }))
    writeFileSync(join(pkgDir, 'index.mjs'), 'export function apply() {}\n')
    writeFileSync(join(pkgDir, 'lib', 'client.js'), 'window.__ModuleLoader__.load({ id: "@example/asset-plugin", factory: () => ({ apply() {} }) });\n')
    writeFileSync(join(pkgDir, 'lib', 'assets', 'icons', 'mark-0123456789ab.svg'), '<svg></svg>')
    writeFileSync(join(pkgDir, 'lib', 'assets', 'pixel-0123456789ab.png'), Buffer.from([137, 80, 78, 71]))
    writeFileSync(join(pkgDir, 'lib', 'assets', 'note.txt'), 'not an asset')
    writeFileSync(join(pkgDir, 'secret.svg'), '<svg>unexported</svg>')

    const ctx = new Context()
    ctx.baseUrl = `${pathToFileURL(dir).href}/`
    await ctx.plugin(Loader)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.loader.create({ name: '@example/asset-plugin' })
    await ctx.loader.await()
    await ctx.plugin(ClientModuleRegistry)

    try {
      const registry = ctx.clientModules
      const svgPath = '/plugins/@example/asset-plugin/assets/icons/mark-0123456789ab.svg'
      const pngPath = '/plugins/@example/asset-plugin/assets/pixel-0123456789ab.png'

      // Carrier fetchBundle: GET, HEAD, 304 ETag, SVG CSP, and 404 containment.
      const svgRes = await registry.fetchBundle(new Request(`http://host${svgPath}`))
      expect(svgRes.status).toBe(200)
      expect(svgRes.headers.get('content-type')).toBe('image/svg+xml')
      expect(svgRes.headers.get('content-security-policy')).toBe("script-src 'none'")
      expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff')
      const etag = svgRes.headers.get('etag')!
      expect(await svgRes.text()).toBe('<svg></svg>')

      const cached = await registry.fetchBundle(new Request(`http://host${svgPath}`, { headers: { 'if-none-match': etag } }))
      expect(cached.status).toBe(304)

      const head = await registry.fetchBundle(new Request(`http://host${pngPath}`, { method: 'HEAD' }))
      expect(head.status).toBe(200)
      expect(head.headers.get('content-type')).toBe('image/png')
      expect(head.headers.get('content-security-policy')).toBeNull()
      expect(await head.text()).toBe('')

      for (const denied of [
        '/plugins/@example/asset-plugin/assets/',
        '/plugins/@example/asset-plugin/assets/note.txt',
        '/plugins/@example/asset-plugin/assets/../secret.svg',
        '/plugins/@example/asset-plugin/assets/missing.svg',
        '/plugins/@example/unknown/assets/mark-0123456789ab.svg',
      ]) {
        expect((await registry.fetchBundle(new Request(`http://host${denied}`))).status).toBe(404)
      }

      // Real HTTP server route streaming over WebServer.
      const address = `http://127.0.0.1:${String(ctx.webServer.port)}`
      const httpRes = await fetch(`${address}${svgPath}`)
      expect(httpRes.status).toBe(200)
      expect(httpRes.headers.get('content-type')).toBe('image/svg+xml')
      expect(await httpRes.text()).toBe('<svg></svg>')

      const httpPng = await fetch(`${address}${pngPath}`)
      expect(httpPng.status).toBe(200)
      expect(new Uint8Array(await httpPng.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]))

      // Cancelling a streamed fetchBundle body closes cleanly.
      const cancelRes = await registry.fetchBundle(new Request(`http://host${svgPath}`))
      await cancelRes.body?.cancel()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
