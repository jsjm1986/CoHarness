/** Node-half composition diagnostics for package metadata and built client bundles. */

import { createHash, Hash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { SourceMap } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { Context, FiberState, type Fiber } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderIndexInjections, type WebServer, type WebRoute } from '@deepseek-ai/dsh-host-webserver'
import * as modulesClient from '../src/client/index.ts'
import { ClientModuleRegistry, bootInjections, openReleaseComboReader, orderByModuleGraph, RELEASE_COMBO_DIGEST_HEADER, type Config } from '../src/index.ts'
import { clientChunkRevision, clientContentRevision, stampClientArtifact } from '../src/artifact-revision.ts'
import type { ClientModuleLoaderTarget, WebBootEntry, WebBootGraph } from '../src/client/index.ts'

const MODULES_ID = '@deepseek-ai/dsh-client-modules'
const UI_RENDERER_ID = '@deepseek-ai/dsh-client-ui-renderer'

const comboPath = (ids: readonly string[], rev: string): string =>
  `/plugins/combo.js??${ids.map(id => `${id}/client.js`).join(',')}&rev=${rev}`
const comboUrl = (ids: readonly string[], rev: string): string => comboPath(ids, rev).slice(1)
const mapUrl = (url: string): string => url.replace(/\/client\.js(?=,|&rev=)/g, '/client.js.map')
const chunkUrl = (id: string, fileName: string, rev: string): string => `/plugins/${id}/${fileName}?rev=${rev}`
const BOOTSTRAP_URL = comboUrl([MODULES_ID], 'boot')
const APPLICATION_URL = comboUrl([UI_RENDERER_ID], 'app')

let root: string | undefined
const contexts: { ctx: Context; ready?: Promise<WebRoute> }[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(async ({ ctx, ready }) => {
    await ready
    await ctx.fiber.dispose()
  }))
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  root = undefined
})

it.each([false, true])('tracks the Web carrier lifetime when server-first is %s', async (serverFirst) => {
  const ctx = new Context()
  contexts.push({ ctx })
  ctx.provide('loader', { entries: () => [] })
  const routes = new Set<WebRoute>()
  const mountServer = () => ctx.plugin((serverCtx) => {
    serverCtx.provide('webServer', {
      register: (route: WebRoute) => {
        routes.add(route)
        return () => { routes.delete(route) }
      },
    } as WebServer)
  })
  let server = serverFirst ? await mountServer() : undefined
  const modules = await ctx.plugin(ClientModuleRegistry)
  const service = ctx.get('clientModules')!
  expect(service.graph().entries).toEqual([])
  expect((await service.fetchBundle(new Request('http://localhost/plugins/missing'))).status).toBe(404)
  if (!serverFirst) {
    expect(routes.size).toBe(0)
    server = await mountServer()
  }
  await expect.poll(() => routes.size).toBe(1)
  await server!.dispose()
  await expect.poll(() => routes.size).toBe(0)
  expect(modules.state).toBe(FiberState.ACTIVE)
  expect((await service.fetchBundle(new Request('http://localhost/plugins/missing'))).status).toBe(404)
  await mountServer()
  await expect.poll(() => routes.size).toBe(1)
  await modules.dispose()
  expect(routes.size).toBe(0)
})

it('publishes this package version and the build commit as the Host release in every composed graph', async () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  const mount = async (commit: string | undefined) => {
    vi.stubEnv('DSH_CLIENT_COMMIT_HASH', commit)
    const ctx = new Context()
    contexts.push({ ctx })
    ctx.provide('loader', { entries: () => [] })
    await ctx.plugin(ClientModuleRegistry)
    vi.unstubAllEnvs()
    return ctx.get('clientModules')!.graph()
  }
  const graph = await mount('abc1234')
  expect(graph.release).toEqual({ version, commit: 'abc1234' })
  expect(bootInjections(graph).at(-1)).toEqual({ kind: 'global', name: '__DSH_BOOT__', value: graph })
  expect(modulesClient.parseBootManifest(graph).release).toEqual({ version, commit: 'abc1234' })
  expect((await mount(undefined)).release).toEqual({ version })
})

/** Create a resolvable package whose client export points at the returned path. */
function writePackage(
  packageName: string,
  metadata: Record<string, unknown> = { dsh: { client: { platform: 'web' } } },
): string {
  root ??= realpathSync(mkdtempSync(join(tmpdir(), 'dsh-client-modules-')))
  const pkgRoot = join(root, 'node_modules', ...packageName.split('/'))
  const clientPath = join(pkgRoot, 'lib', 'client.js')
  mkdirSync(pkgRoot, { recursive: true })
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
    name: packageName,
    exports: {
      './client': './lib/client.js',
      './package.json': './package.json',
    },
    ...metadata,
  }))
  return clientPath
}

/** Create a built package with the supplied client declaration. */
function writeBuiltPackage(packageName: string, client: Record<string, unknown> = {}): string {
  const clientPath = writePackage(packageName, { dsh: { client: { platform: 'web', ...client } } })
  mkdirSync(dirname(clientPath), { recursive: true })
  writeFileSync(clientPath, 'module.exports = {}\n')
  return clientPath
}

/** Construct the node-half service and capture its plugin-bundle route. */
function constructWithRoute(
  packageNames: string[],
  options: {
    contextBaseUrl?: string
    entryBaseUrl?: string
    isolation?: string | null
    internal?: NonNullable<Context['loader']['internal']>
    config?: Config
  } = {},
): { context: Context; service: ClientModuleRegistry; route: Promise<WebRoute> } {
  const ctx = new Context()
  const owned: typeof contexts[number] = { ctx }
  contexts.push(owned)
  ctx.baseUrl = options.contextBaseUrl ?? pathToFileURL(root!).href + '/'
  ctx.provide('loader', {
    internal: options.internal,
    *entries() {
      for (const packageName of packageNames) {
        yield {
          options: { name: packageName, __unstable_enable_client_isolation: options.isolation },
          fiber: {},
          disabled: false,
          parent: { tree: { ctx: { baseUrl: options.entryBaseUrl ?? ctx.baseUrl } } },
        }
      }
    },
  })
  const route = Promise.withResolvers<WebRoute>()
  const webServer: Pick<WebServer, 'port' | 'register' | 'tapIndex'> = {
    port: 0,
    register: (candidate) => {
      if (candidate.path === '/plugins') route.resolve(candidate)
      return () => {}
    },
    tapIndex: () => () => {},
  }
  ctx.provide('webServer', webServer as WebServer)
  const service = new ClientModuleRegistry(ctx, options.config)
  owned.ready = route.promise
  return { context: ctx, service, route: route.promise }
}

/** Construct the node-half service over the enabled fixture entries. */
function construct(packageNames: string[]): ClientModuleRegistry {
  return constructWithRoute(packageNames).service
}

/** Invoke the registered plugin route and capture status, headers, and bytes. */
async function routeRequest(route: Promise<WebRoute>, url: string, method = 'GET', acceptEncoding?: string,
  extraHeaders?: Record<string, string>): Promise<{
  status: number
  headers: Record<string, string> | undefined
  body: Buffer
}> {
  let status = 0
  let headers: Record<string, string> | undefined
  let body = Buffer.alloc(0)
  const response = {
    writeHead(nextStatus: number, nextHeaders?: Record<string, string>) {
      status = nextStatus
      headers = nextHeaders
      return response
    },
    end(chunk?: Uint8Array) {
      body = chunk === undefined ? Buffer.alloc(0) : Buffer.from(chunk)
      return response
    },
  } as unknown as ServerResponse
  const resolved = new URL(url, 'http://localhost/')
  const request = {
    method,
    url: `${resolved.pathname}${resolved.search}`,
    headers: { ...(acceptEncoding === undefined ? {} : { 'accept-encoding': acceptEncoding }), ...extraHeaders },
  } as IncomingMessage
  await (await route).handler(request, response)
  return { status, headers, body }
}

/** Execute the exact first inline script emitted by the Host boot rows. */
function injectedFacade(graph: WebBootGraph): { html: string; target: ClientModuleLoaderTarget } {
  const html = renderIndexInjections(
    '<html><head></head><body><script type="module" src="/index.js"></script></body></html>',
    bootInjections(graph),
  )
  const source = /<script data-dsh-module-queue>([\s\S]*?)<\/script>/.exec(html)?.[1]
  if (source === undefined) throw new Error('missing injected ModuleLoader facade script')
  const window: { __ModuleLoader__?: ClientModuleLoaderTarget } = {}
  runInNewContext(source, { window })
  if (window.__ModuleLoader__ === undefined) throw new Error('facade script did not install __ModuleLoader__')
  return { html, target: window.__ModuleLoader__ }
}

const bootGraph = (): WebBootGraph => ({
  rev: 'graph',
  entries: [
    { id: MODULES_ID, url: comboUrl([MODULES_ID], 'm'), rev: 'm' },
    { id: UI_RENDERER_ID, url: comboUrl([UI_RENDERER_ID], 'r'), rev: 'r' },
  ],
  batches: [
    {
      phase: 'bootstrap',
      url: BOOTSTRAP_URL,
      rev: 'boot',
      entries: [MODULES_ID],
    },
    {
      phase: 'application',
      url: APPLICATION_URL,
      rev: 'app',
      entries: [UI_RENDERER_ID],
    },
  ],
})

describe('HTML bootstrap facade', () => {
  it('precedes blocking preloads and the boot graph, then becomes the live registration target', async () => {
    const graph = bootGraph()
    const { html, target } = injectedFacade(graph)
    const facadeAt = html.indexOf('window.__ModuleLoader__=')
    const applicationAt = html.indexOf(
      `<link rel="preload" as="script" href="${APPLICATION_URL.replaceAll('&', '&amp;')}">`,
    )
    const bootstrapAt = html.indexOf(`<script src="${BOOTSTRAP_URL.replaceAll('&', '&amp;')}"></script>`)
    const graphAt = html.indexOf('globalThis["__DSH_BOOT__"] = ')
    const entryAt = html.indexOf('<script type="module" src="/index.js"></script>')
    expect([facadeAt, applicationAt, bootstrapAt, graphAt, entryAt]).toEqual([...new Set([
      facadeAt, applicationAt, bootstrapAt, graphAt, entryAt,
    ])].sort((a, b) => a - b))

    target.load({ id: MODULES_ID, factory: () => modulesClient })
    const system = target.create({
      boot: graph,
      staticModules: {},
      loadBundle: async (url) => {
        expect(url).toBe(APPLICATION_URL)
        target.load({ id: UI_RENDERER_ID, factory: () => ({ marker: 'ui-renderer' }) })
      },
    })

    expect(target.mode).toBe('live')
    expect(target.pendingQueue).toEqual([])
    expect(system.manifest.rev).toBe('graph')
    expect(await system.import(MODULES_ID)).toBe(modulesClient)
    expect(await system.import(`${UI_RENDERER_ID}/client`)).toEqual({ marker: 'ui-renderer' })
    expect(() => target.create({ boot: graph, staticModules: {} }))
      .toThrow('create called after module-system boot')
  })

  it('preloads required application combos and leaves optional combos for after mount', () => {
    const graph = bootGraph()
    const secondId = '@fixture/second-application-combo'
    const secondUrl = comboUrl([secondId], 'app-2')
    graph.entries.push({ id: secondId, url: comboUrl([secondId], 'row-2'), rev: 'row-2' })
    graph.batches.push({ phase: 'application', url: secondUrl, rev: 'app-2', entries: [secondId] })
    const optionalId = '@fixture/optional'
    graph.entries.push({ id: optionalId, url: comboUrl([optionalId], 'row-3'), rev: 'row-3', optional: true })
    graph.batches.push({ phase: 'application', url: comboUrl([optionalId], 'app-3'), rev: 'app-3', entries: [optionalId] })
    expect(bootInjections(graph).flatMap(row => row.kind === 'script-preload' ? [row.src] : []))
      .toEqual([APPLICATION_URL, secondUrl])
  })

  it('rejects a page that did not preload the modules bundle', () => {
    const graph = bootGraph()
    const { target } = injectedFacade(graph)
    expect(() => target.create({ boot: graph, staticModules: {} }))
      .toThrow(`HTML did not preload ${MODULES_ID}/client.js`)
  })

  it('rejects a bootstrap bundle with a runtime external', () => {
    const graph = bootGraph()
    const { target } = injectedFacade(graph)
    target.load({
      id: MODULES_ID,
      factory: (require) => {
        require('react')
        return modulesClient
      },
    })
    expect(() => target.create({ boot: graph, staticModules: {} }))
      .toThrow(`${MODULES_ID}/client.js requested external "react"`)
  })

  it.each([
    null,
    { ...modulesClient, createClientModuleSystem: undefined },
    { ...modulesClient, apply: undefined },
  ])('rejects a bootstrap bundle without the complete module face', (exports) => {
    const graph = bootGraph()
    const { target } = injectedFacade(graph)
    target.load({ id: MODULES_ID, factory: () => exports as unknown as Record<string, unknown> })
    expect(() => target.create({ boot: graph, staticModules: {} }))
      .toThrow(`${MODULES_ID}/client.js did not export the bootstrap module face`)
  })
})

describe('client bundle activation', () => {
  it.each(['v1', 'v2'] as const)(
    'resolves %s package metadata from the owning entry tree',
    (version) => {
      const packageName = `@fixture/entry-base-${version}`
      const clientPath = writePackage(packageName)
      const hostPath = join(dirname(clientPath), 'index.js')
      mkdirSync(dirname(hostPath), { recursive: true })
      writeFileSync(hostPath, 'export default {}\n')
      writeFileSync(clientPath, 'module.exports = {}\n')
      const contextBaseUrl = pathToFileURL(join(root!, 'profile')).href + '/'
      const entryBaseUrl = pathToFileURL(join(root!, 'overlay')).href + '/'
      const calls: unknown[][] = []
      const resolveSync = (...args: unknown[]) => {
        calls.push(args)
        return { format: 'module' as const, url: pathToFileURL(hostPath).href }
      }
      const internal = { version, resolveSync }

      const { service } = constructWithRoute([packageName], {
        contextBaseUrl,
        entryBaseUrl,
        internal: internal as NonNullable<Context['loader']['internal']>,
      })

      expect(calls).toEqual(version === 'v2'
        ? [[entryBaseUrl, { specifier: packageName, attributes: {} }]]
        : [[packageName, entryBaseUrl, {}]])
      expect(service.clientPath(packageName)).toBe(clientPath)
      expect(service.graph().entries.map(entry => entry.id)).toEqual([packageName])
    },
  )

  it('derives the browser module id from a file entry owning manifest', () => {
    const packageName = '@fixture/file-entry'
    const clientPath = writePackage(packageName)
    const hostPath = join(dirname(clientPath), 'index.js')
    mkdirSync(dirname(hostPath), { recursive: true })
    writeFileSync(hostPath, 'export default {}\n')
    writeFileSync(clientPath, 'module.exports = {}\n')

    const service = construct([pathToFileURL(hostPath).href])

    expect(service.clientPath(packageName)).toBe(clientPath)
    expect(service.graph().entries.map(entry => entry.id)).toEqual([packageName])
  })

  it.each(['relative', 'absolute'] as const)(
    'finds the owning manifest through the %s-path fallback without Node loader internals',
    (kind) => {
      const packageName = `@fixture/${kind}-fallback-entry`
      const clientPath = writePackage(packageName)
      const packageRoot = dirname(dirname(clientPath))
      const hostPath = join(packageRoot, 'index.js')
      mkdirSync(dirname(clientPath), { recursive: true })
      writeFileSync(hostPath, 'export default {}\n')
      writeFileSync(clientPath, 'module.exports = {}\n')
      const loaderName = kind === 'relative' ? './index.js' : hostPath

      const { service } = constructWithRoute([loaderName], {
        entryBaseUrl: pathToFileURL(packageRoot).href + '/',
      })

      expect(service.clientPath(packageName)).toBe(clientPath)
      expect(service.graph().entries.map(entry => entry.id)).toEqual([packageName])
    },
  )

  it.each(['v1', 'v2', 'worker'] as const)(
    'derives a file entry package id through the %s Loader resolver',
    (version) => {
      const packageName = `@fixture/file-entry-${version}`
      const clientPath = writePackage(packageName)
      const hostPath = join(dirname(clientPath), 'index.js')
      mkdirSync(dirname(hostPath), { recursive: true })
      writeFileSync(hostPath, 'export default {}\n')
      writeFileSync(clientPath, 'module.exports = {}\n')
      const loaderName = pathToFileURL(hostPath).href
      const entryBaseUrl = pathToFileURL(join(root!, 'overlay')).href + '/'
      const calls: unknown[][] = []
      const resolveSync = (...args: unknown[]) => {
        calls.push(args)
        return { format: 'module' as const, url: loaderName }
      }
      const internal = { version, resolveSync }

      const { service } = constructWithRoute([loaderName], {
        entryBaseUrl,
        internal: internal as NonNullable<Context['loader']['internal']>,
      })

      expect(calls).toEqual(version === 'v2'
        ? [[entryBaseUrl, { specifier: loaderName, attributes: {} }]]
        : [[loaderName, entryBaseUrl, {}]])
      expect(service.graph().entries.map(entry => entry.id)).toEqual([packageName])
    },
  )

  it('rejects distinct active Loader sources for one browser package', () => {
    const packageName = '@fixture/duplicate-source'
    const clientPath = writePackage(packageName)
    const hostPath = join(dirname(clientPath), 'index.js')
    mkdirSync(dirname(hostPath), { recursive: true })
    writeFileSync(hostPath, 'export default {}\n')
    writeFileSync(clientPath, 'module.exports = {}\n')
    const alias = './duplicate-source.js'
    const internal = {
      version: 'v2' as const,
      resolveSync: () => ({ format: 'module' as const, url: pathToFileURL(hostPath).href }),
    }

    expect(() => constructWithRoute([packageName, alias], {
      internal: internal as unknown as NonNullable<Context['loader']['internal']>,
    })).toThrow(
      `client-modules: package ${packageName} resolves from multiple active Loader sources:`,
    )
  })

  it('promotes the remaining Loader source after the selected alias unloads', async () => {
    const packageName = '@fixture/duplicate-source-recovery'
    const clientPath = writePackage(packageName)
    const hostPath = join(dirname(clientPath), 'index.js')
    mkdirSync(dirname(hostPath), { recursive: true })
    writeFileSync(hostPath, 'export default {}\n')
    writeFileSync(clientPath, 'module.exports = {}\n')
    const alias = './duplicate-source-recovery.js'
    const entries = [packageName]
    const internal = {
      version: 'v2' as const,
      resolveSync: () => ({ format: 'module' as const, url: pathToFileURL(hostPath).href }),
    }
    const { context, service } = constructWithRoute(entries, {
      internal: internal as unknown as NonNullable<Context['loader']['internal']>,
    })
    const firstRevision = service.graph().entries[0]!.rev
    const warning = vi.spyOn(context.logger, 'warn').mockImplementation(() => undefined)

    entries.push(alias)
    emitLoaderEntryChange(context, alias)
    await Promise.resolve()
    expect(warning).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining(`package ${packageName} resolves from multiple active Loader sources`) as string,
    }))
    expect(service.graph().entries[0]!.rev).toBe(firstRevision)

    entries.splice(entries.indexOf(packageName), 1)
    emitLoaderEntryChange(context, packageName)
    await Promise.resolve()
    expect(service.graph().entries.map(entry => entry.id)).toEqual([packageName])
    expect(service.graph().entries[0]!.rev).toBe(firstRevision)
    expect(service.clientPath(packageName)).toBe(clientPath)
  })

  it('uses owning-tree package resolution for an import-only Worker module loader', () => {
    const packageName = '@fixture/worker-loader'
    writeBuiltPackage(packageName, {})
    const internal = {
      version: 'worker',
      import: async () => ({}),
    } as unknown as NonNullable<Context['loader']['internal']>

    const { service } = constructWithRoute([packageName], { internal })

    expect(service.graph().entries.map(entry => entry.id)).toEqual([packageName])
  })

  it('allows sibling dsh roles', () => {
    const currentName = '@fixture/current-client-field'
    const clientPath = writePackage(currentName, {
      dsh: {
        bundle: { patch: './cordis.patch.yml' },
        client: { platform: 'web' },
        profile: { bundles: [] },
      },
    })
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n')
    expect(construct([currentName]).graph().entries.map(entry => entry.id)).toEqual([currentName])
  })

  it('separates optional responses after promoting dependencies used by required packages', () => {
    const extra = '@fixture/extra'
    const dependency = '@fixture/dependency'
    const provider = '@fixture/provider'
    const chat = '@fixture/chat'
    writeBuiltPackage(extra, { optional: true })
    writeBuiltPackage(dependency, { optional: true, inject: [provider] })
    writeBuiltPackage(provider, { optional: true })
    writeBuiltPackage(chat, { external: [`${dependency}/client`] })
    const composed = construct([extra, provider, dependency, chat]).graph()

    expect(composed.entries.filter(row => row.optional).map(row => row.id)).toEqual([extra])
    expect(composed.batches.map(batch => batch.entries)).toEqual([[provider, dependency, chat], [extra]])
    expect(bootInjections(composed).flatMap(row => row.kind === 'script-preload' ? [row.src] : []))
      .toEqual([composed.batches[0]?.url])
  })

  it('leaves a missing optional bundle out of the graph and stops when it supplies a required package', () => {
    const extra = '@fixture/absent-extra'
    const chat = '@fixture/chat'
    const path = writePackage(extra, { dsh: { client: { platform: 'web', optional: true } } })
    writeBuiltPackage(chat)
    expect(construct([extra, chat]).graph().entries.map(row => row.id)).toEqual([chat])

    writeBuiltPackage(chat, { inject: [extra] })
    expect(() => construct([extra, chat])).toThrow(path)
  })

  it('rejects an invalid client optional declaration', () => {
    const name = '@fixture/bad-optional'
    writeBuiltPackage(name, { optional: 'yes' })
    expect(() => construct([name])).toThrow(`${name} dsh.client.optional must be a boolean`)
  })

  it('groups missing bundles under one source-build instruction with a package/path list', () => {
    const firstName = '@fixture/missing-first'
    const secondName = '@fixture/missing-second'
    const firstPath = writePackage(firstName)
    const secondPath = writePackage(secondName)
    expect(() => construct([firstName, secondName])).toThrow([
      'client-modules: 2 client packages failed to compose:',
      '  client bundles not found; run `pnpm run build` before launch:',
      `    - package: ${firstName}`,
      `      path: ${firstPath}`,
      `    - package: ${secondName}`,
      `      path: ${secondPath}`,
    ].join('\n'))
  })

  it('does not report other bundle read failures as missing builds', () => {
    const packageName = '@fixture/unreadable-client'
    const clientPath = writePackage(packageName)
    mkdirSync(clientPath, { recursive: true })
    let thrown: unknown
    try {
      construct([packageName])
    } catch (error) {
      thrown = error
    }
    expect(String(thrown)).toContain('client-modules: 1 client package failed to compose:')
    expect(String(thrown)).toContain('  other failures:')
    expect(String(thrown)).toContain('EISDIR')
    expect(String(thrown)).not.toContain('pnpm run build')
  })

  it('falls back to a generated-file map when an authored map is malformed', async () => {
    const packageName = '@fixture/malformed-source-map'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n')
    writeFileSync(`${clientPath}.map`, '{')
    const torn = constructWithRoute([packageName])
    const tornRow = torn.service.graph().entries[0]!
    const tornScript = (await routeRequest(torn.route, tornRow.url)).body.toString('utf8')
    expect(tornScript).toContain(`sourceMappingURL=${mapUrl(tornRow.url).slice('plugins/'.length)}`)
    const fallback = await routeRequest(torn.route, mapUrl(torn.service.graph().batches[0]!.url))
    expect(JSON.parse(fallback.body.toString('utf8'))).toMatchObject({
      sections: [{ map: { sources: [`/plugins/${packageName}/client.js`] } }],
    })

    writeFileSync(`${clientPath}.map`, '{"version":3,"sources":[null]}\n')
    expect(() => construct([packageName])).not.toThrow()

    writeFileSync(`${clientPath}.map`, JSON.stringify({
      version: 3,
      names: [],
      mappings: 'AAAA',
      sourceRoot: 'http://[',
      sources: ['src/index.ts'],
    }))
    const invalidUrl = constructWithRoute([packageName])
    const invalidMapUrl = mapUrl(invalidUrl.service.graph().batches[0]!.url)
    expect(JSON.parse((await routeRequest(invalidUrl.route, invalidMapUrl)).body.toString('utf8'))).toMatchObject({
      sections: [{ map: { sources: [`/plugins/${packageName}/client.js`] } }],
    })
  })

  it('reads a source map only on its first map GET', async () => {
    const packageName = '@fixture/lazy-source-map'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n//# sourceMappingURL=client.js.map')
    writeFileSync(`${clientPath}.map`, '{')
    const { service, route } = constructWithRoute([packageName])
    const batch = service.graph().batches[0]!
    const sourceMapUrl = mapUrl(batch.url)

    const script = await routeRequest(route, batch.url)
    expect(script.status).toBe(200)
    expect((await routeRequest(route, sourceMapUrl, 'HEAD')).body).toHaveLength(0)
    writeFileSync(`${clientPath}.map`, JSON.stringify({
      version: 3,
      names: [],
      mappings: 'AAAA',
      sources: ['src/first.ts'],
    }))
    const first = await routeRequest(route, sourceMapUrl)
    expect(JSON.parse(first.body.toString('utf8'))).toMatchObject({
      sections: [{ map: { sources: [`/plugins/${packageName}/src/first.ts`] } }],
    })

    writeFileSync(`${clientPath}.map`, JSON.stringify({
      version: 3,
      names: [],
      mappings: 'AAAA',
      sources: ['src/second.ts'],
    }))
    expect((await routeRequest(route, sourceMapUrl)).body).toEqual(first.body)
    expect((await routeRequest(route, batch.url)).body).toEqual(script.body)
  })

  it('retains a materialized resource when an unrelated row recomposes the graph', async () => {
    const stablePackage = '@fixture/stable-source-map'
    const rebuiltPackage = '@fixture/rebuilt-neighbor'
    const stablePath = writePackage(stablePackage)
    const rebuiltPath = writePackage(rebuiltPackage)
    for (const clientPath of [stablePath, rebuiltPath]) {
      mkdirSync(dirname(clientPath), { recursive: true })
      writeFileSync(clientPath, 'module.exports = {}\n//# sourceMappingURL=client.js.map')
      writeFileSync(`${clientPath}.map`, JSON.stringify({
        version: 3,
        names: [],
        mappings: 'AAAA',
        sources: ['src/first.ts'],
      }))
    }
    const { service, route } = constructWithRoute([stablePackage, rebuiltPackage])
    const stableUrl = service.graph().entries.find(entry => entry.id === stablePackage)!.url
    const stableMapUrl = mapUrl(stableUrl)
    const first = await routeRequest(route, stableMapUrl)
    const stableChunkPath = join(dirname(stablePath), 'client.stable.js')
    writeFileSync(stableChunkPath, 'module.exports = { generation: 1 }\n')
    const stableRow = service.graph().entries.find(entry => entry.id === stablePackage)!
    const stableChunkUrl = chunkUrl(stablePackage, 'client.stable.js', stableRow.rev)
    const firstChunk = await routeRequest(route, stableChunkUrl)

    writeFileSync(`${stablePath}.map`, JSON.stringify({
      version: 3,
      names: [],
      mappings: 'AAAA',
      sources: ['src/second.ts'],
    }))
    writeFileSync(stableChunkPath, 'module.exports = { generation: 2 }\n')
    writeFileSync(rebuiltPath, 'module.exports = { rebuilt: true }\n')
    service.rebuilt(rebuiltPackage)

    expect((await routeRequest(route, stableMapUrl)).body).toEqual(first.body)
    expect((await routeRequest(route, stableChunkUrl)).body).toEqual(firstChunk.body)
  })

  it('maps packed combo sections back to each generated client bundle', async () => {
    const names = ['@fixture/generated-first', '@fixture/generated-second']
    for (const [index, packageName] of names.entries()) {
      const clientPath = writePackage(packageName)
      mkdirSync(dirname(clientPath), { recursive: true })
      writeFileSync(
        clientPath,
        `window.generation = ${String(index)}\n//# sourceURL=packages/client/generated-${String(index)}/lib/client.js`,
      )
    }

    const { service, route } = constructWithRoute(names)
    const batch = service.graph().batches[0]!
    const script = (await routeRequest(route, batch.url)).body.toString('utf8')
    expect(script).not.toContain('//# sourceURL=')
    expect(script).toContain(`//# sourceMappingURL=${mapUrl(batch.url).slice('plugins/'.length)}`)
    const payload = JSON.parse((await routeRequest(route, mapUrl(batch.url))).body.toString('utf8')) as {
      sections: { map: { mappings: string; sources: string[]; sourcesContent: string[] } }[]
    }
    expect(payload.sections.map(section => section.map)).toEqual([
      {
        version: 3,
        names: [],
        mappings: 'AAAA',
        sources: ['/packages/client/generated-0/lib/client.js'],
        sourcesContent: ['window.generation = 0\n'],
      },
      {
        version: 3,
        names: [],
        mappings: 'AAAA',
        sources: ['/packages/client/generated-1/lib/client.js'],
        sourcesContent: ['window.generation = 1\n'],
      },
    ])
    const consumer = new SourceMap(payload as unknown as ConstructorParameters<typeof SourceMap>[0])
    expect(consumer.findEntry(0, 0)).toMatchObject({
      originalSource: '/packages/client/generated-0/lib/client.js',
    })
    expect(consumer.findEntry(2, 0)).toMatchObject({
      originalSource: '/packages/client/generated-1/lib/client.js',
    })
  })

  it('retains one prior immutable batch generation across rebuild recomposition', async () => {
    const packageName = '@fixture/batch-rebuild-race'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = { generation: 1 }\n')
    const { service, route } = constructWithRoute([packageName])
    const first = service.graph().batches[0]!.url
    const firstSize = service.artifactBaseline(packageName)!.size

    writeFileSync(clientPath, 'module.exports = { generation: 200 }\n')
    service.rebuilt(packageName)
    const second = service.graph().batches[0]!.url
    expect(second).not.toBe(first)
    expect(service.artifactBaseline(packageName)!.size).toBeGreaterThan(firstSize)
    expect((await routeRequest(route, first)).status).toBe(200)
    expect((await routeRequest(route, second)).status).toBe(200)

    writeFileSync(clientPath, 'module.exports = { generation: 3000 }\n')
    service.rebuilt(packageName)
    const third = service.graph().batches[0]!.url
    expect([first, second]).not.toContain(third)
    expect((await routeRequest(route, first)).status).toBe(404)
    expect((await routeRequest(route, second)).status).toBe(200)
    expect((await routeRequest(route, third)).status).toBe(200)
  })

  it('preserves artifact revisions across registry restarts and scan order changes', () => {
    const firstName = '@fixture/startup-revision-first'
    const secondName = '@fixture/startup-revision-second'
    writeBuiltPackage(firstName, {})
    writeBuiltPackage(secondName, {})

    const service = construct([firstName, secondName])
    expect(construct([firstName, secondName]).graph()).toEqual(service.graph())
    const reversed = construct([secondName, firstName]).graph()
    for (const entry of service.graph().entries) {
      expect(reversed.entries.find(row => row.id === entry.id)).toEqual(entry)
    }
    const firstPath = service.clientPath(firstName)!
    const firstStat = statSync(firstPath)
    expect(service.artifactBaseline(firstName)).toEqual({
      path: firstPath,
      mtimeMs: firstStat.mtimeMs,
      ctimeMs: firstStat.ctimeMs,
      size: firstStat.size,
    })
    expect(service.artifactBaseline('@fixture/unknown')).toBeUndefined()
  })

  it('keeps content-marked revisions stable across filesystem generations', () => {
    const packageName = '@fixture/content-marked-revision'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    const bundle = stampClientArtifact('module.exports = {}\n', [])
    writeFileSync(clientPath, bundle)
    const initialTime = new Date(1_700_000_000_000)
    utimesSync(clientPath, initialTime, initialTime)
    const first = construct([packageName]).graph()

    writeFileSync(clientPath, bundle)
    const copiedTime = new Date(initialTime.getTime() + 10_000)
    utimesSync(clientPath, copiedTime, copiedTime)
    const copied = construct([packageName]).graph()
    expect(copied.entries[0]!.rev).toBe(first.entries[0]!.rev)
    expect(copied.batches).toEqual(first.batches)
  })

  it('keeps graph, subscriptions and response bytes when a marked entry is copied or touched', async () => {
    const packageName = '@fixture/content-marked-rebuild'
    const clientPath = writeBuiltPackage(packageName)
    writeFileSync(clientPath, stampClientArtifact('module.exports = {}\n', []))
    const service = construct([packageName])
    const before = service.graph()
    const changed = vi.fn()
    const rebuilt = vi.fn()
    service.onGraphChanged(changed)
    service.onRebuilt(rebuilt)
    const url = 'https://fixture.invalid/' + before.entries[0]!.url
    const response = await service.fetchBundle(new Request(url))
    const body = await response.text()
    const original = statSync(clientPath)
    utimesSync(clientPath, original.atime, new Date(original.mtimeMs + 10_000))
    expect(service.rebuilt(packageName)).toBe(before.entries[0]!.rev)
    expect(service.graph()).toBe(before)
    expect(changed).not.toHaveBeenCalled()
    expect(rebuilt).not.toHaveBeenCalled()
    expect(await (await service.fetchBundle(new Request(url))).text()).toBe(body)
    expect(service.artifactBaseline(packageName)!.mtimeMs).toBe(statSync(clientPath).mtimeMs)
  })

  it('invalidates marked entries for changed lazy content and agrees with a fresh registry', () => {
    const packageName = '@fixture/content-marked-lazy-rebuild'
    const clientPath = writeBuiltPackage(packageName)
    writeFileSync(clientPath, stampClientArtifact('module.exports = {}\n', [{ fileName: 'client.lazy.js', code: 'exports.value = 1\n' }]))
    const service = construct([packageName])
    const before = service.graph()
    const changed = vi.fn()
    service.onGraphChanged(changed)
    writeFileSync(clientPath, stampClientArtifact('module.exports = {}\n', [{ fileName: 'client.lazy.js', code: 'exports.value = 2\n' }]))
    const original = statSync(clientPath)
    utimesSync(clientPath, original.atime, new Date(original.mtimeMs + 10_000))
    expect(service.rebuilt(packageName)).not.toBe(before.entries[0]!.rev)
    expect(changed).toHaveBeenCalledOnce()
    expect(service.graph()).toEqual(construct([packageName]).graph())
  })

  it('keeps the initial graph and subscribers unchanged when a rebuild has identical artifacts', () => {
    const packageName = '@fixture/unchanged-rebuild'
    writeBuiltPackage(packageName, {})
    const service = construct([packageName])
    const graph = service.graph()
    const onRebuilt = vi.fn()
    const onGraphChanged = vi.fn()
    service.onRebuilt(onRebuilt)
    service.onGraphChanged(onGraphChanged)

    expect(service.rebuilt(packageName)).toBe(graph.entries[0]!.rev)
    expect(service.graph()).toBe(graph)
    expect(onRebuilt).not.toHaveBeenCalled()
    expect(onGraphChanged).not.toHaveBeenCalled()
  })

  it('hashes only metadata when publishing legacy initial and rebuilt artifact revisions', () => {
    const packageName = '@fixture/metadata-revision'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    const bundle = `module.exports = ${JSON.stringify('x'.repeat(64 * 1024))}\n`
    writeFileSync(clientPath, bundle)
    const update = vi.spyOn(Hash.prototype, 'update')
    try {
      const service = construct([packageName])
      writeFileSync(clientPath, `module.exports = ${JSON.stringify('y'.repeat(64 * 1024))}\n`)
      service.rebuilt(packageName)
      const inputBytes = update.mock.calls.map(([input]) => Buffer.byteLength(input))
      expect(inputBytes.length).toBeGreaterThan(0)
      expect(inputBytes.reduce((total, bytes) => total + bytes, 0)).toBeLessThan(4 * 1024)
    } finally {
      update.mockRestore()
    }
  })

  it('keeps the filesystem metadata policy for unmarked artifacts beside sibling chunks', () => {
    const packageName = '@fixture/chunk-revision'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n')
    const timestamp = new Date(1_700_000_000_000)
    utimesSync(clientPath, timestamp, timestamp)
    writeFileSync(join(dirname(clientPath), 'client.extra.js'), 'module.exports = { chunk: 1 }\n')
    const first = construct([packageName]).graph().entries[0]!
    writeFileSync(join(dirname(clientPath), 'client.extra.js'), 'module.exports = { chunk: 2 }\n')
    const changed = construct([packageName]).graph().entries[0]!
    expect(changed.rev).toBe(first.rev)
  })

  it('serves Brotli, gzip, or identity for one immutable response by Accept-Encoding', async () => {
    const packageName = '@fixture/precompressed'
    writeBuiltPackage(packageName, {})
    const { service, route } = constructWithRoute([packageName])
    const url = service.graph().entries[0]!.url

    const identity = await routeRequest(route, url, 'GET', 'identity')
    expect(identity.status).toBe(200)
    expect(identity.headers?.['content-encoding']).toBeUndefined()
    expect(identity.headers?.vary).toBe('Accept-Encoding')
    const plain = identity.body

    // Variants compress in the background; poll until Brotli settles.
    await expect.poll(async () => (
      (await routeRequest(route, url, 'GET', 'br')).headers?.['content-encoding']
    )).toBe('br')
    const brotli = await routeRequest(route, url, 'GET', 'gzip, br')
    expect(brotli.headers?.['content-encoding']).toBe('br')
    expect(brotliDecompressSync(brotli.body)).toEqual(plain)

    const gzip = await routeRequest(route, url, 'GET', 'gzip')
    expect(gzip.headers?.['content-encoding']).toBe('gzip')
    expect(gunzipSync(gzip.body)).toEqual(plain)

    const unsupported = await routeRequest(route, url, 'GET', 'deflate')
    expect(unsupported.headers?.['content-encoding']).toBeUndefined()
    expect(unsupported.body).toEqual(plain)
  })

  it.each(['bytes', 'build stamp'])('agrees with a fresh registry after rebuilding changed %s', (change) => {
    const packageName = '@fixture/changed-rebuild'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n')
    const timestamp = new Date(1_700_000_000_000)
    utimesSync(clientPath, timestamp, timestamp)
    const service = construct([packageName])
    const before = service.graph()
    const initialStat = statSync(clientPath)
    if (change === 'bytes') {
      writeFileSync(clientPath, 'module.exports = { changed: true }\n')
      utimesSync(clientPath, initialStat.atime, initialStat.mtime)
    } else {
      utimesSync(clientPath, initialStat.atime, new Date(initialStat.mtimeMs + 1_000))
    }

    const rev = service.rebuilt(packageName)
    expect(rev).not.toBe(before.entries[0]!.rev)
    expect(construct([packageName]).graph()).toEqual(service.graph())
  })

  it('changes revisions when a same-size rewrite preserves mtime', async () => {
    const packageName = '@fixture/restored-mtime'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = { generation: 1 }\n')
    const timestamp = new Date(1_700_000_000_000)
    utimesSync(clientPath, timestamp, timestamp)
    const service = construct([packageName])
    const before = service.artifactBaseline(packageName)!
    const first = service.graph()
    // ctime is OS-owned; cross its millisecond before the write on every supported filesystem.
    await expect.poll(() => Date.now()).toBeGreaterThan(Math.ceil(before.ctimeMs))
    writeFileSync(clientPath, 'module.exports = { generation: 2 }\n')
    utimesSync(clientPath, timestamp, timestamp)
    expect(statSync(clientPath)).toMatchObject({ mtimeMs: before.mtimeMs, size: before.size })

    expect(service.rebuilt(packageName)).not.toBe(first.entries[0]!.rev)
    expect(construct([packageName]).graph()).toEqual(service.graph())
  })

  it('confirms a release combo only when its published executable bytes match', async () => {
    const ids = ['@deepseek-ai/dsh-release-fixture-a', '@deepseek-ai/dsh-release-fixture-b']
    for (const [i, id] of ids.entries()) {
      const client = writeBuiltPackage(id)
      const source = stampClientArtifact(`module.exports = ${String(i)}\n`, [])
      writeFileSync(client, source)
      const releasePath = join(root!, 'packages', 'client', `fixture-${String(i)}`)
      mkdirSync(join(releasePath, 'lib'), { recursive: true })
      writeFileSync(join(releasePath, 'package.json'), JSON.stringify({ name: id, exports: { './client': './lib/client.js' } }))
      writeFileSync(join(releasePath, 'lib', 'client.js'), source)
    }
    const { service, route } = constructWithRoute(ids)
    const url = service.graph().batches[0]!.url
    const readRelease = openReleaseComboReader(root!)
    const local = await readRelease(`/${url}`)
    expect(local).toBeDefined()
    const proof = { 'x-dsh-gateway-principal': 'fixture', [RELEASE_COMBO_DIGEST_HEADER]: local!.sha256 }
    const confirmed = await routeRequest(route, url, 'GET', 'br', proof)
    expect(confirmed).toMatchObject({ status: 204, headers: { [RELEASE_COMBO_DIGEST_HEADER]: local!.sha256 }, body: Buffer.alloc(0) })
    const publicResult = await routeRequest(route, url, 'GET', 'identity', { [RELEASE_COMBO_DIGEST_HEADER]: local!.sha256 })
    expect(publicResult.status).toBe(200)
    expect(publicResult.body).toEqual(local!.body)
    const mismatched = await routeRequest(route, url, 'GET', 'identity', {
      ...proof, [RELEASE_COMBO_DIGEST_HEADER]: createHash('sha256').update('other bytes').digest('hex'),
    })
    expect(mismatched.status).toBe(200)
    expect(mismatched.headers?.[RELEASE_COMBO_DIGEST_HEADER]).toBeUndefined()
    expect(mismatched.body).toEqual(local!.body)
    const unpublished = url.replace(/rev=[0-9a-f]+$/u, 'rev=000000000000')
    expect((await routeRequest(route, unpublished, 'GET', 'identity', proof)).status).toBe(404)
    expect(await readRelease(`/${unpublished}`)).toBeUndefined()
    expect(await readRelease(`/${mapUrl(url)}`)).toBeUndefined()
  })

  it('enforces release combo canonical bounds, index retries, concurrency limits, and byte budgets', async () => {
    const release = mkdtempSync(join(tmpdir(), 'dsh-release-combos-'))
    const outside = mkdtempSync(join(tmpdir(), 'dsh-release-outside-'))
    try {
      const writePkg = (folder: string, manifest: unknown, clientSource?: string | Buffer) => {
        const dir = join(release, 'packages', 'client', folder)
        mkdirSync(join(dir, 'lib'), { recursive: true })
        writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
        if (clientSource !== undefined) writeFileSync(join(dir, 'lib', 'client.js'), clientSource)
        return dir
      }
      // Retry index creation after an initial failure (missing packages/ directory).
      const retryReader = openReleaseComboReader(release)
      expect(await retryReader('/plugins/combo.js??@deepseek-ai/dsh-alpha/client.js&rev=000000000000')).toBeUndefined()

      // Populate valid packages (string and conditional object exports), ignored manifests, and symlink escapes.
      const srcA = stampClientArtifact('module.exports = "a"\n', [])
      const srcB = stampClientArtifact('module.exports = "b"\n', [])
      const srcBig1 = stampClientArtifact(`module.exports = "${'x'.repeat(4_500_000)}"\n`, [])
      const srcBig2 = stampClientArtifact(`module.exports = "${'y'.repeat(4_500_000)}"\n`, [])
      const emptyStampedLen = Buffer.byteLength(stampClientArtifact('module.exports = ""\n', []))
      const srcOverflow = stampClientArtifact(`module.exports = "${'z'.repeat(8 * 1024 * 1024 - emptyStampedLen + 64)}"\n`, [])
      const srcRenderedOverflow = stampClientArtifact(`module.exports = "${'w'.repeat(8 * 1024 * 1024 - emptyStampedLen - 16)}"\n`, [])
      const revOf = (src: string): string => clientContentRevision(Buffer.from(src))!

      writePkg('alpha', { name: '@deepseek-ai/dsh-alpha', exports: { './client': './lib/client.js' } }, srcA)
      writePkg('beta', { name: '@deepseek-ai/dsh-beta', exports: { './client': { default: './lib/client.js' } } }, srcB)
      writePkg('big-one', { name: '@deepseek-ai/dsh-big-one', exports: { './client': './lib/client.js' } }, srcBig1)
      writePkg('big-two', { name: '@deepseek-ai/dsh-big-two', exports: { './client': './lib/client.js' } }, srcBig2)
      writePkg('overflow', { name: '@deepseek-ai/dsh-overflow', exports: { './client': './lib/client.js' } }, srcOverflow)
      writePkg('rendered-overflow', { name: '@deepseek-ai/dsh-rendered-overflow', exports: { './client': './lib/client.js' } }, srcRenderedOverflow)
      writePkg('empty', { name: '@deepseek-ai/dsh-empty', exports: { './client': './lib/client.js' } }, '')
      writePkg('unstamped', { name: '@deepseek-ai/dsh-unstamped', exports: { './client': './lib/client.js' } }, 'module.exports = 1\n')
      writePkg('ignored-non-workspace', { name: '@other/pkg', exports: { './client': './lib/client.js' } }, srcA)
      writePkg('ignored-no-client', { name: '@deepseek-ai/dsh-no-client', exports: {} })

      // Symlinked package.json pointing outside packages/ is ignored during indexing.
      const outsidePkgJson = join(outside, 'package.json')
      writeFileSync(outsidePkgJson, JSON.stringify({ name: '@deepseek-ai/dsh-escaped-manifest', exports: { './client': './lib/client.js' } }))
      const escapedManifestDir = join(release, 'packages', 'client', 'escaped-manifest')
      mkdirSync(escapedManifestDir, { recursive: true })
      symlinkSync(outsidePkgJson, join(escapedManifestDir, 'package.json'))

      // Symlinked lib/client.js pointing outside its owning package directory is rejected.
      const outsideClient = join(outside, 'client.js')
      writeFileSync(outsideClient, srcA)
      const escapedClientDir = writePkg('escaped-client', { name: '@deepseek-ai/dsh-escaped-client', exports: { './client': './lib/client.js' } })
      symlinkSync(outsideClient, join(escapedClientDir, 'lib', 'client.js'))

      // Symlink alias of releaseRoot itself must still canonicalize packagesRoot cleanly.
      const releaseAlias = join(outside, 'release-alias')
      symlinkSync(release, releaseAlias)
      const reader = openReleaseComboReader(releaseAlias)

      const targetA = `/plugins/combo.js??@deepseek-ai/dsh-alpha/client.js&rev=${revOf(srcA)}`
      const targetB = `/plugins/combo.js??@deepseek-ai/dsh-beta/client.js&rev=${revOf(srcB)}`
      const targetBig1 = `/plugins/combo.js??@deepseek-ai/dsh-big-one/client.js&rev=${revOf(srcBig1)}`
      const targetBig2 = `/plugins/combo.js??@deepseek-ai/dsh-big-two/client.js&rev=${revOf(srcBig2)}`

      // Retry reader recovers after packages/ is populated and resolves single-entry rev.
      expect(await retryReader(targetA)).toBeDefined()

      // Oversized target URL, malformed target URL, duplicate/non-workspace resources, unknown package.
      expect(await reader(`/plugins/combo.js??${'a'.repeat(3100)}&rev=000000000000`)).toBeUndefined()
      expect(await reader('/plugins/not-combo.js')).toBeUndefined()
      expect(await reader('/plugins/combo.js??@deepseek-ai/dsh-alpha/client.js,@deepseek-ai/dsh-alpha/client.js&rev=000000000000')).toBeUndefined()
      expect(await reader('/plugins/combo.js??@deepseek-ai/dsh-missing/client.js&rev=000000000000')).toBeUndefined()
      expect(await reader('/plugins/combo.js??@deepseek-ai/dsh-escaped-manifest/client.js&rev=000000000000')).toBeUndefined()

      // Escaped client.js symlink, empty file, unstamped file, disk size > 8 MiB, and rendered body > 8 MiB.
      expect(await reader(`/plugins/combo.js??@deepseek-ai/dsh-escaped-client/client.js&rev=${revOf(srcA)}`)).toBeUndefined()
      expect(await reader('/plugins/combo.js??@deepseek-ai/dsh-empty/client.js&rev=000000000000')).toBeUndefined()
      expect(await reader('/plugins/combo.js??@deepseek-ai/dsh-unstamped/client.js&rev=000000000000')).toBeUndefined()
      expect(await reader(`/plugins/combo.js??@deepseek-ai/dsh-overflow/client.js&rev=${revOf(srcOverflow)}`)).toBeUndefined()
      expect(await reader(`/plugins/combo.js??@deepseek-ai/dsh-rendered-overflow/client.js&rev=${revOf(srcRenderedOverflow)}`)).toBeUndefined()

      // Concurrent reads: same-target dedup + MAX_CONCURRENT_READS (8) ceiling drops the 9th concurrent target.
      const extraTargets: string[] = []
      for (let i = 0; i < 6; i += 1) {
        const src = stampClientArtifact(`module.exports = "extra-${String(i)}"\n`, [])
        writePkg(`extra-${String(i)}`, { name: `@deepseek-ai/dsh-extra-${String(i)}`, exports: { './client': './lib/client.js' } }, src)
        extraTargets.push(`/plugins/combo.js??@deepseek-ai/dsh-extra-${String(i)}/client.js&rev=${revOf(src)}`)
      }
      const concurrentReader = openReleaseComboReader(release)
      const [firstA, dedupA, firstB, ...rest] = await Promise.all([
        concurrentReader(targetA),
        concurrentReader(targetA),
        concurrentReader(targetB),
        ...extraTargets.map(target => concurrentReader(target)),
        concurrentReader(targetBig1),
      ])
      const droppedBig = rest.pop()
      expect(firstA).toBeDefined()
      expect(dedupA).toBe(firstA)
      expect(firstB).toBeDefined()
      expect(rest.every(result => result !== undefined)).toBe(true)
      expect(droppedBig).toBeUndefined()

      // LRU cache hit (touches entry) and byte-budget eviction across two >4 MiB entries.
      expect(await concurrentReader(targetA)).toBe(firstA)
      expect(await concurrentReader(targetBig1)).toBeDefined()
      expect(await concurrentReader(targetBig2)).toBeDefined()

      // Duplicate package name inside packages/ causes indexing to reject and reader returns undefined.
      writePkg('alpha-dup', { name: '@deepseek-ai/dsh-alpha', exports: { './client': './lib/client.js' } }, srcA)
      const duplicateReader = openReleaseComboReader(release)
      expect(await duplicateReader(targetA)).toBeUndefined()
    } finally {
      rmSync(release, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('reuses shared application responses when an optional transport group is present', async () => {
    const shared = ['@fixture/shared-before', '@fixture/shared-after']
    const optional = '@fixture/optional-panel'
    for (const id of [...shared, optional]) writeBuiltPackage(id)
    const config = { applicationBatchGroups: [[optional]] }
    const withoutOptional = constructWithRoute(shared, { config })
    const withOptional = constructWithRoute([shared[0]!, optional, shared[1]!], { config })
    const baseline = withoutOptional.service.graph()
    const added = withOptional.service.graph()

    expect(added.entries.map(row => row.id)).toEqual([shared[0], optional, shared[1]])
    const sharedBatch = added.batches.find(batch => batch.entries.includes(shared[0]!))!
    expect(sharedBatch.url).toBe(baseline.batches[0]!.url)
    expect(sharedBatch.entries).toEqual(shared)
    expect(added.batches.map(batch => batch.entries)).toEqual([shared, [optional]])
    expect((await routeRequest(withOptional.route, sharedBatch.url)).body)
      .toEqual((await routeRequest(withoutOptional.route, baseline.batches[0]!.url)).body)
  })

  it.each([
    { groups: [[]], message: 'must name at least one package' },
    { groups: [['@fixture/panel/client']], message: 'bare package name' },
    { groups: [['not a package']], message: 'bare package name' },
    { groups: [[MODULES_ID]], message: 'bootstrap package' },
    { groups: [['@deepseek-ai/dsh-client-runtime']], message: 'bootstrap package' },
    { groups: [['@fixture/panel', '@fixture/panel']], message: 'repeated application batch package' },
    { groups: [['@fixture/panel'], ['@fixture/panel']], message: 'repeated application batch package' },
  ])('rejects an invalid application transport group: $groups', ({ groups, message }) => {
    expect(() => ClientModuleRegistry.Config({ applicationBatchGroups: groups })).toThrow(message)
  })

  it('keeps inactive transport groups out of the response table', () => {
    const id = '@fixture/shared-only'
    writeBuiltPackage(id)
    const baseline = constructWithRoute([id])
    const configured = constructWithRoute([id], { config: { applicationBatchGroups: [['@fixture/inactive']] } })
    expect(ClientModuleRegistry.Config({})).toEqual({ applicationBatchGroups: [] })
    expect(configured.service.graph()).toEqual(baseline.service.graph())
  })

  it('orders transport groups by configuration while preserving graph and within-group order', () => {
    const ids = ['@fixture/group-b', '@fixture/shared', '@fixture/group-a-last', '@fixture/group-a-first']
    for (const id of ids) writeBuiltPackage(id)
    const { service } = constructWithRoute(ids, { config: { applicationBatchGroups: [
      [ids[3]!, ids[2]!], [ids[0]!],
    ] } })
    expect(service.graph().entries.map(row => row.id)).toEqual(ids)
    expect(service.graph().batches.map(batch => batch.entries)).toEqual([[ids[1]], [ids[2], ids[3]], [ids[0]]])
  })

  it('rebuilds an optional transport group without invalidating shared responses', async () => {
    const common = '@fixture/shared-rebuild'
    const optional = '@fixture/optional-rebuild'
    writeBuiltPackage(common)
    const path = writeBuiltPackage(optional)
    const { service, route } = constructWithRoute([common, optional], {
      config: { applicationBatchGroups: [[optional]] },
    })
    const before = service.graph()
    const commonBefore = before.batches.find(batch => batch.entries.includes(common))!
    const optionalBefore = before.batches.find(batch => batch.entries.includes(optional))!
    const retained = await routeRequest(route, optionalBefore.url)
    writeFileSync(path, 'module.exports = { generation: 2 }\n')
    service.rebuilt(optional)
    const after = service.graph()
    expect(after.batches.find(batch => batch.entries.includes(common))!.url).toBe(commonBefore.url)
    expect(after.batches.find(batch => batch.entries.includes(optional))!.url).not.toBe(optionalBefore.url)
    expect((await routeRequest(route, optionalBefore.url)).body).toEqual(retained.body)
  })

  it.each([false, true])('splits startup combos before the map-form URL exceeds 3 KiB when grouped=%s', async (grouped) => {
    const packageNames = Array.from({ length: 48 }, (_, index) => (
      `@fixture/combo-url-${String(index).padStart(3, '0')}-${'x'.repeat(40)}`
    ))
    const sourceMap = JSON.stringify({
      version: 3,
      names: [],
      mappings: 'AAAA',
      sources: ['src/index.ts'],
    })
    for (const packageName of packageNames) {
      const clientPath = writePackage(packageName)
      mkdirSync(dirname(clientPath), { recursive: true })
      writeFileSync(clientPath, 'module.exports = {}\n')
      writeFileSync(`${clientPath}.map`, sourceMap)
    }

    const { service, route } = constructWithRoute(packageNames,
      grouped ? { config: { applicationBatchGroups: [packageNames] } } : {})
    const batches = service.graph().batches.filter(batch => batch.phase === 'application')
    expect(batches.length).toBeGreaterThan(1)
    expect(batches.flatMap(batch => batch.entries)).toEqual(packageNames)
    for (const batch of batches) {
      expect(Buffer.byteLength(batch.url)).toBeLessThanOrEqual(3 * 1024)
      expect(Buffer.byteLength(mapUrl(batch.url))).toBeLessThanOrEqual(3 * 1024)
      expect((await routeRequest(route, batch.url)).status).toBe(200)
      expect((await routeRequest(route, mapUrl(batch.url))).status).toBe(200)
    }
    for (let index = 0; index < batches.length - 1; index += 1) {
      const entries = [...batches[index]!.entries, batches[index + 1]!.entries[0]!]
      expect(Buffer.byteLength(mapUrl(comboPath(entries, '0'.repeat(12))))).toBeGreaterThan(3 * 1024)
    }
  })

  it('serves the source map beside a registered client bundle', async () => {
    const packageName = '@fixture/source-map'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n//# sourceMappingURL=client.js.map')
    const map = '{"version":3,"names":[],"mappings":"AAAA","sources":["../../../packages/client/demo/src/index.tsx","https://cdn.example.test/library.js"]}\n'
    writeFileSync(`${clientPath}.map`, map)
    const { service, route } = constructWithRoute([packageName])
    const row = service.graph().entries[0]!
    const singleScript = await routeRequest(route, row.url)
    expect(singleScript.body.toString('utf8')).toContain(`sourceMappingURL=${mapUrl(row.url).slice('plugins/'.length)}`)
    const singleMap = await routeRequest(route, mapUrl(row.url))
    expect(singleMap.status).toBe(200)
    expect(singleMap.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=31536000, immutable',
      vary: 'Accept-Encoding',
    })
    expect(JSON.parse(singleMap.body.toString('utf8'))).toMatchObject({
      version: 3,
      file: 'client.js',
      sections: [{
        offset: { line: 0, column: 0 },
        map: {
          ...(JSON.parse(map) as Record<string, unknown>),
          sources: ['/packages/client/demo/src/index.tsx', 'https://cdn.example.test/library.js'],
        },
      }],
    })

    const batch = service.graph().batches[0]!
    expect(batch).toMatchObject({ phase: 'application', entries: [packageName] })
    const batchScript = await routeRequest(route, batch.url)
    expect(batchScript.status).toBe(200)
    expect(batchScript.headers?.['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(batchScript.body.toString('utf8')).toContain(`//# sourceMappingURL=${mapUrl(batch.url).slice('plugins/'.length)}`)
    const shellResponse = await service.fetchBundle(new Request(new URL(batch.url, 'dsh-app://app/')))
    expect(shellResponse.status).toBe(200)
    expect(shellResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(await shellResponse.text()).toBe(batchScript.body.toString('utf8'))
    expect((await routeRequest(route, batch.url, 'HEAD')).body).toHaveLength(0)
    expect((await routeRequest(route, batch.url, 'POST')).status).toBe(405)
    const batchMap = await routeRequest(route, mapUrl(batch.url))
    const parsedBatchMap = JSON.parse(batchMap.body.toString('utf8')) as unknown
    const parsedPluginMap = JSON.parse(map) as Record<string, unknown>
    expect(parsedBatchMap).toMatchObject({
      version: 3,
      file: 'client.js',
      sections: [{
        offset: { line: 0, column: 0 },
        map: {
          ...parsedPluginMap,
          sources: ['/packages/client/demo/src/index.tsx', 'https://cdn.example.test/library.js'],
        },
      }],
    })
    expect((await routeRequest(route, `${row.url}&stale=1`.replace(`rev=${row.rev}`, 'rev=stale'))).status).toBe(404)

    writeFileSync(`${clientPath}.map`, '{"version":3,"names":[],"mappings":"AAAA","sources":["src/changed.tsx"]}\n')
    const entryStat = statSync(clientPath)
    utimesSync(clientPath, entryStat.atime, new Date(entryStat.mtimeMs + 1_000))
    const nextRev = service.rebuilt(packageName)
    expect(nextRev).not.toBe(row.rev)
    const nextRow = service.graph().entries[0]!
    expect(nextRow.rev).toBe(nextRev)
    const nextMap = await routeRequest(route, mapUrl(nextRow.url))
    expect(JSON.parse(nextMap.body.toString('utf8'))).toMatchObject({
      sections: [{ map: { sources: ['/plugins/@fixture/source-map/src/changed.tsx'] } }],
    })
  })

  it('emits document-relative references whose trailers resolve under the document base', async () => {
    const packageName = '@fixture/relative-refs'
    const clientPath = writePackage(packageName)
    const chunkName = 'client.lazy.js'
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = { load: () => require.async("./client.lazy.js") }\n')
    writeFileSync(join(dirname(clientPath), chunkName), 'module.exports = {}\n')
    const { service, route } = constructWithRoute([packageName])
    const graph = service.graph()
    const references = [...graph.entries.map(row => row.url), ...graph.batches.map(batch => batch.url)]
    for (const reference of references) {
      expect(reference).not.toMatch(/^\//)
    }

    const script = (await routeRequest(route, graph.batches[0]!.url)).body.toString('utf8')
    const trailer = /sourceMappingURL=(\S+)/.exec(script)?.[1]
    for (const base of ['http://example.test/', 'http://example.test/mount/', 'http://example.test/mount/index.html']) {
      const scriptUrl = new URL(graph.batches[0]!.url, base)
      expect(trailer).toBeDefined()
      const mapUrlResolved = new URL(trailer!, scriptUrl)
      expect(mapUrlResolved.href).toBe(new URL(mapUrl(graph.batches[0]!.url), base).href)
      expect(mapUrlResolved.pathname).toBe(scriptUrl.pathname)
    }

    const row = graph.entries[0]!
    const chunkRequestUrl = chunkUrl(packageName, chunkName, row.rev)
    const chunkScript = (await routeRequest(route, chunkRequestUrl)).body.toString('utf8')
    const chunkTrailer = /sourceMappingURL=(\S+)/.exec(chunkScript)?.[1]
    expect(chunkTrailer).toBe(`${chunkName}.map?rev=${row.rev}`)
    for (const base of ['http://example.test/mount/', 'http://example.test/mount/index.html']) {
      const chunkUrlResolved = new URL(chunkRequestUrl.slice(1), base)
      expect(new URL(chunkTrailer!, chunkUrlResolved).href).toBe(new URL(chunkUrl(packageName, chunkName, row.rev).replace('.js?', '.js.map?').slice(1), base).href)
    }
  })

  it('serves a package-local chunk only after its versioned URL is requested', async () => {
    const packageName = '@fixture/chunked'
    const clientPath = writePackage(packageName)
    const chunkPath = join(dirname(clientPath), 'client.terminal.js')
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = { load: () => require.async("./client.terminal.js") }\n')
    const { service, route } = constructWithRoute([packageName])
    const row = service.graph().entries[0]!

    const startup = await routeRequest(route, row.url)
    expect(startup.status).toBe(200)
    expect(startup.body.toString('utf8')).not.toContain('terminal loaded')
    expect((await routeRequest(route, chunkUrl(packageName, 'client.terminal.js', row.rev))).status).toBe(404)

    writeFileSync(chunkPath, 'module.exports = { marker: "terminal loaded" }\n')
    const url = chunkUrl(packageName, 'client.terminal.js', row.rev)
    const head = await routeRequest(route, url, 'HEAD')
    expect(head.status).toBe(200)
    expect(head.body).toHaveLength(0)
    const chunk = await routeRequest(route, url)
    expect(chunk.status).toBe(200)
    expect(chunk.body.toString('utf8')).toContain('terminal loaded')
    expect(chunk.body.toString('utf8')).toContain(`sourceMappingURL=client.terminal.js.map?rev=${row.rev}`)
    expect((await routeRequest(route, url.replace('.js?', '.js.map?'))).status).toBe(200)
    expect((await routeRequest(route, url.replace(`rev=${row.rev}`, 'rev=stale'))).status).toBe(404)
  })

  it('publishes chunk identities without reading siblings or maps before their own GET', async () => {
    const packageName = '@fixture/published-lazy-chunk'
    const clientPath = writeBuiltPackage(packageName)
    const fileName = 'client.preview.js'
    const chunkPath = join(dirname(clientPath), fileName)
    const code = 'module.exports = { marker: "preview" }\n//# sourceMappingURL=client.preview.js.map\n'
    writeFileSync(clientPath, stampClientArtifact('module.exports = {}\n', [{ fileName, code }]))
    const { service, route, context } = constructWithRoute([packageName])
    const row = service.graph().entries[0]!
    expect(row.chunks).toEqual({ [fileName]: clientChunkRevision(code) })
    const url = chunkUrl(packageName, fileName, row.chunks![fileName]!)
    expect((await routeRequest(route, url)).status).toBe(404)
    writeFileSync(chunkPath, code)
    mkdirSync(`${chunkPath}.map`)
    const warn = vi.spyOn(context.logger, 'warn')
    try {
      expect((await routeRequest(route, url, 'HEAD')).body).toHaveLength(0)
      const script = await routeRequest(route, url)
      expect(script.status).toBe(200)
      expect(script.body.toString('utf8')).toContain(`sourceMappingURL=${fileName}.map?rev=${row.chunks![fileName]}`)
      expect(warn).not.toHaveBeenCalled()
      rmSync(`${chunkPath}.map`, { recursive: true })
      writeFileSync(`${chunkPath}.map`, JSON.stringify({ version: 3, names: [], mappings: 'AAAA', sources: ['src/preview.ts'] }))
      expect(JSON.parse((await routeRequest(route, url.replace('.js?', '.js.map?'))).body.toString('utf8'))).toMatchObject({
        sections: [{ map: { sources: [`/plugins/${packageName}/src/preview.ts`] } }],
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('retains identical chunk URLs and response bytes across an owner-only rebuild', async () => {
    const packageName = '@fixture/chunk-content-revision'
    const clientPath = writeBuiltPackage(packageName)
    const fileName = 'client.preview.js'
    const chunkPath = join(dirname(clientPath), fileName)
    const code = 'module.exports = { marker: "stable preview" }\n'
    const siblings = [{ fileName, code }]
    writeFileSync(chunkPath, code)
    writeFileSync(clientPath, stampClientArtifact('module.exports = { ui: 1 }\n', siblings))
    const { service, route } = constructWithRoute([packageName])
    const before = service.graph().entries[0]!
    const url = chunkUrl(packageName, fileName, before.chunks![fileName]!)
    const original = await routeRequest(route, url)
    expect((await routeRequest(route, chunkUrl(packageName, fileName, before.rev))).body).toEqual(original.body)

    writeFileSync(clientPath, stampClientArtifact('module.exports = { ui: 2 }\n', siblings))
    const stat = statSync(clientPath)
    utimesSync(clientPath, stat.atime, new Date(stat.mtimeMs + 1_000))
    const revision = service.rebuilt(packageName)!
    expect(revision).not.toBe(before.rev)
    expect(service.graph().entries[0]!.chunks).toEqual(before.chunks)
    expect((await routeRequest(route, url)).body).toEqual(original.body)
    expect((await routeRequest(route, chunkUrl(packageName, fileName, revision))).body).toEqual(original.body)
    expect((await routeRequest(route, chunkUrl(packageName, fileName, before.rev))).status).toBe(404)
    expect((await routeRequest(route, url)).headers).toEqual(original.headers)
  })

  it.each([
    ['inline', false], ['inline', true], ['multiline', false], ['multiline', true],
  ] as const)('serves %s debug-directive strings with a real map trailer: %s', async (literalKind, withMap) => {
    const packageName = '@fixture/inline-debug-directive'
    const clientPath = writeBuiltPackage(packageName)
    const fileName = 'client.preview.js'
    const executable = literalKind === 'inline'
      ? 'const comment = `//# sourceURL=` + "template.js"; module.exports = { comment };\n'
      : 'const comment = `first\n//# sourceURL=template.js`; module.exports = { comment };\n'
    const code = executable + (withMap ? '//# sourceMappingURL=client.preview.js.map\n' : '')
    writeFileSync(join(dirname(clientPath), fileName), code)
    writeFileSync(clientPath, stampClientArtifact('module.exports = {}\n', [{ fileName, code }]))
    const { service, route } = constructWithRoute([packageName])
    const row = service.graph().entries[0]!
    const response = await routeRequest(route, chunkUrl(packageName, fileName, row.chunks![fileName]!))
    expect(response.status).toBe(200)
    expect(response.body.toString('utf8')).toContain(executable)
    const module = { exports: {} }
    runInNewContext(response.body.toString('utf8'), { module })
    expect(module.exports).toEqual({ comment: (literalKind === 'inline' ? '' : 'first\n') + '//# sourceURL=template.js' })
    const mapUrl = chunkUrl(packageName, fileName, row.chunks![fileName]!).replace('.js?', '.js.map?')
    const map = JSON.parse((await routeRequest(route, mapUrl)).body.toString('utf8')) as {
      sections: { map: { sources: string[] } }[]
    }
    expect(map.sections[0]!.map.sources).toEqual([`/plugins/${packageName}/${fileName}`])
  })

  it('rejects old, unknown and extra-parameter chunk URLs after a completed lazy-code rebuild', async () => {
    const packageName = '@fixture/changed-published-chunk'
    const clientPath = writeBuiltPackage(packageName)
    const fileName = 'client.preview.js'
    const chunkPath = join(dirname(clientPath), fileName)
    const entry = 'module.exports = {}\n'
    const first = 'module.exports = { marker: "first" }\n'
    writeFileSync(chunkPath, first)
    writeFileSync(clientPath, stampClientArtifact(entry, [{ fileName, code: first }]))
    const { service, route } = constructWithRoute([packageName])
    const original = service.graph().entries[0]!
    const oldUrl = chunkUrl(packageName, fileName, original.chunks![fileName]!)
    expect((await routeRequest(route, oldUrl)).status).toBe(200)

    const next = 'module.exports = { marker: "next" }\n'
    writeFileSync(chunkPath, next)
    writeFileSync(clientPath, stampClientArtifact(entry, [{ fileName, code: next }]))
    const stat = statSync(clientPath)
    utimesSync(clientPath, stat.atime, new Date(stat.mtimeMs + 1_000))
    service.rebuilt(packageName)
    const current = service.graph().entries[0]!
    const url = chunkUrl(packageName, fileName, current.chunks![fileName]!)
    expect(url).not.toBe(oldUrl)
    expect((await routeRequest(route, url)).body.toString('utf8')).toContain('"next"')
    for (const invalid of [
      oldUrl, url + '&extra=1', url + '&rev=other', url.replace(/\?rev=.*/u, ''),
      chunkUrl(packageName, 'client.unpublished.js', current.rev),
      chunkUrl(packageName, 'client.unpublished.js', current.chunks![fileName]!),
    ]) expect((await routeRequest(route, invalid)).status).toBe(404)
    expect((await routeRequest(route, chunkUrl(packageName, fileName, current.rev))).status).toBe(200)
  })

  it('refuses changed on-disk chunk bytes under an already published immutable URL', async () => {
    const packageName = '@fixture/torn-published-chunk'
    const clientPath = writeBuiltPackage(packageName)
    const fileName = 'client.preview.js'
    const code = 'module.exports = { marker: "published" }\n'
    writeFileSync(clientPath, stampClientArtifact('module.exports = {}\n', [{ fileName, code }]))
    writeFileSync(join(dirname(clientPath), fileName), 'module.exports = { marker: "unpublished" }\n')
    const { service, route } = constructWithRoute([packageName])
    const row = service.graph().entries[0]!
    const url = chunkUrl(packageName, fileName, row.chunks![fileName]!)
    await expect(routeRequest(route, url)).rejects.toThrow('does not match its published chunk revision')
  })

  it('serves restored chunk bytes on the next explicit GET after a failed immutable response', async () => {
    const packageName = '@fixture/restored-published-chunk'
    const clientPath = writeBuiltPackage(packageName)
    const fileName = 'client.preview.js'
    const chunkPath = join(dirname(clientPath), fileName)
    const code = 'module.exports = { marker: "published" }\n'
    const siblings = [{ fileName, code }]
    writeFileSync(clientPath, stampClientArtifact('module.exports = { ui: 1 }\n', siblings))
    writeFileSync(chunkPath, 'module.exports = { marker: "unpublished" }\n')
    const { service, route } = constructWithRoute([packageName])
    const before = service.graph().entries[0]!
    const url = chunkUrl(packageName, fileName, before.chunks![fileName]!)
    await expect(routeRequest(route, url)).rejects.toThrow('does not match its published chunk revision')

    writeFileSync(chunkPath, code)
    writeFileSync(clientPath, stampClientArtifact('module.exports = { ui: 2 }\n', siblings))
    const stat = statSync(clientPath)
    utimesSync(clientPath, stat.atime, new Date(stat.mtimeMs + 1_000))
    expect(service.rebuilt(packageName)).not.toBe(before.rev)
    expect(service.graph().entries[0]!.chunks).toEqual(before.chunks)
    const restored = await routeRequest(route, url)
    expect(restored.status).toBe(200)
    expect(restored.body.toString('utf8')).toContain('"published"')
    expect(restored.body.toString('utf8')).not.toContain('"unpublished"')
  })

  it('keeps executable revisions independent of authored debug map changes', async () => {
    const packageName = '@fixture/map-independent-chunk'
    const clientPath = writeBuiltPackage(packageName)
    const fileName = 'client.preview.js'
    const chunkPath = join(dirname(clientPath), fileName)
    const code = 'module.exports = {}\n'
    writeFileSync(chunkPath, code)
    const bundle = stampClientArtifact('module.exports = {}\n', [{ fileName, code }])
    writeFileSync(clientPath, bundle)
    const { service } = constructWithRoute([packageName])
    const original = service.graph()
    writeFileSync(`${chunkPath}.map`, '{"version":3,"names":[],"sources":["src/changed.ts"],"mappings":"AAAA"}')
    expect(service.rebuilt(packageName)).toBe(original.entries[0]!.rev)
    expect(service.graph()).toBe(original)
    expect(construct([packageName]).graph()).toEqual(original)
  })

  it('publishes a new chunk revision when a completed build rewrites only the entry timestamp', async () => {
    const packageName = '@fixture/chunk-only-rebuild'
    const clientPath = writePackage(packageName)
    const chunkPath = join(dirname(clientPath), 'client.terminal.js')
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = { load: () => require.async("./client.terminal.js") }\n')
    writeFileSync(chunkPath, 'module.exports = { generation: 1 }\n')
    const { service, route } = constructWithRoute([packageName])
    const firstRow = service.graph().entries[0]!
    const firstUrl = chunkUrl(packageName, 'client.terminal.js', firstRow.rev)
    expect((await routeRequest(route, firstUrl)).body.toString('utf8')).toContain('generation: 1')

    writeFileSync(chunkPath, 'module.exports = { generation: 2 }\n')
    const entryStat = statSync(clientPath)
    const completed = new Date(entryStat.mtimeMs + 1_000)
    utimesSync(clientPath, entryStat.atime, completed)
    const nextRev = service.rebuilt(packageName)!
    expect(nextRev).not.toBe(firstRow.rev)
    expect((await routeRequest(route, firstUrl)).status).toBe(404)
    const nextUrl = chunkUrl(packageName, 'client.terminal.js', nextRev)
    expect((await routeRequest(route, nextUrl)).body.toString('utf8')).toContain('generation: 2')
  })

  it('applies sourceRoot before relocating absolute-looking section sources', async () => {
    const packageName = '@fixture/source-root'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n')
    writeFileSync(`${clientPath}.map`, JSON.stringify({
      version: 3,
      names: [],
      mappings: 'AAAA',
      sourceRoot: '../root',
      sources: ['/absolute.ts'],
    }))
    const { service, route } = constructWithRoute([packageName])
    const response = await routeRequest(route, mapUrl(service.graph().batches[0]!.url))
    const map = JSON.parse(response.body.toString('utf8')) as {
      sections: { map: { sourceRoot?: string; sources: string[] } }[]
    }
    expect(map.sections[0]?.map).toMatchObject({
      sources: ['/plugins/@fixture/root/absolute.ts'],
    })
    expect(map.sections[0]?.map).not.toHaveProperty('sourceRoot')
  })

  it('maps a non-zero second batch section through a standard source-map consumer', async () => {
    const firstName = '@fixture/offset-first'
    const secondName = '@fixture/offset-second'
    const firstPath = writePackage(firstName)
    const secondPath = writePackage(secondName)
    for (const [path, source] of [
      [firstPath, '../../../packages/demo/first.ts'],
      [secondPath, '../../../packages/demo/second.ts'],
    ] as const) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'window.first = true\nwindow.second = true\n')
      writeFileSync(`${path}.map`, JSON.stringify({
        version: 3,
        names: [],
        mappings: 'AAAA',
        sources: [source],
        sourcesContent: ['export {}\n'],
      }))
    }
    const { service, route } = constructWithRoute([firstName, secondName])
    const response = await routeRequest(route, mapUrl(service.graph().batches[0]!.url))
    const payload = JSON.parse(response.body.toString('utf8')) as ConstructorParameters<typeof SourceMap>[0]
    const sections = (payload as unknown as {
      sections: { offset: { line: number; column: number } }[]
    }).sections
    expect(sections.map(section => section.offset)).toEqual([
      { line: 0, column: 0 },
      { line: 3, column: 0 },
    ])
    const consumer = new SourceMap(payload)
    expect(consumer.findEntry(0, 0)).toMatchObject({ originalSource: '/packages/demo/first.ts' })
    expect(consumer.findEntry(3, 0)).toMatchObject({ originalSource: '/packages/demo/second.ts' })
  })

  it('combines a generated-file fallback with a later authored map', async () => {
    const unmappedName = '@fixture/unmapped-first'
    const mappedName = '@fixture/mapped-second'
    const unmappedPath = writePackage(unmappedName)
    const mappedPath = writePackage(mappedName)
    mkdirSync(dirname(unmappedPath), { recursive: true })
    mkdirSync(dirname(mappedPath), { recursive: true })
    writeFileSync(unmappedPath, 'window.unmapped = true\n')
    writeFileSync(mappedPath, 'window.mapped = true\n')
    writeFileSync(`${mappedPath}.map`, JSON.stringify({
      version: 3,
      names: [],
      mappings: 'AAAA',
      sources: ['../../../packages/demo/mapped.ts'],
      sourcesContent: ['export {}\n'],
    }))

    const { service, route } = constructWithRoute([unmappedName, mappedName])
    const response = await routeRequest(route, mapUrl(service.graph().batches[0]!.url))
    const payload = JSON.parse(response.body.toString('utf8')) as ConstructorParameters<typeof SourceMap>[0]
    const consumer = new SourceMap(payload)
    expect(consumer.findEntry(0, 0)).toMatchObject({
      originalSource: `/plugins/${unmappedName}/client.js`,
    })
    expect(consumer.findEntry(2, 0)).toMatchObject({ originalSource: '/packages/demo/mapped.ts' })
  })
})

function emitLoaderEntryChange(context: Context, name: string): void {
  context.emit('internal/plugin', {
    entry: { options: { name } },
  } as Fiber)
}

describe('shared module declarations', () => {
  it('accepts external requests and carries them onto the graph row', () => {
    const packageName = '@fixture/shared-declared'
    writeBuiltPackage(packageName, { external: ['react'] })
    expect(construct([packageName]).graph().entries).toEqual([{
      id: packageName,
      url: expect.stringContaining(`plugins/combo.js??${packageName}/client.js&rev=`) as string,
      rev: expect.any(String) as string,
      external: ['react'],
    }])
  })

  it('omits external when the package declares no requests', () => {
    const packageName = '@fixture/shared-absent'
    writeBuiltPackage(packageName, {})
    const [row] = construct([packageName]).graph().entries
    expect(row).not.toHaveProperty('external')
  })

  it('does not silently activate a plugin requesting a separate script or style environment', () => {
    const name = '@fixture/isolated'
    writeBuiltPackage(name)
    for (const isolation of ['script', 'style', 'scriptandstyle', 'unknown']) {
      expect(() => constructWithRoute([name], { isolation })).toThrow('unsupported client isolation')
    }
    expect(constructWithRoute([name], { isolation: null }).service.graph().entries).toHaveLength(1)
  })

  it('rejects a non-array external', () => {
    const packageName = '@fixture/external-not-array'
    writeBuiltPackage(packageName, { external: 'react' })
    expect(() => construct([packageName]))
      .toThrow(`client-modules: ${packageName} dsh.client.external must be a string array`)
  })
})

describe('module graph order', () => {
  const entry = (id: string, fields: Partial<WebBootEntry> = {}): WebBootEntry =>
    ({ id, url: comboUrl([id], '0'), rev: '0', ...fields })
  const ids = (entries: readonly WebBootEntry[]): string[] => entries.map(row => row.id)

  it('places every requested package row before its consumers along a chain', () => {
    expect(ids(orderByModuleGraph([
      entry('ui', { external: ['slots'] }),
      entry('slots', { external: ['render'] }),
      entry('render'),
    ]))).toEqual(['render', 'slots', 'ui'])
  })

  it('places a shared package row before both arms of a diamond', () => {
    expect(ids(orderByModuleGraph([
      entry('app', { external: ['left', 'right'] }),
      entry('left', { external: ['vendor'] }),
      entry('right', { external: ['vendor'] }),
      entry('vendor'),
    ]))).toEqual(['vendor', 'left', 'right', 'app'])
  })

  it('resolves a /client request onto the requested package row', () => {
    expect(ids(orderByModuleGraph([
      entry('ui', { external: ['runtime/client'] }),
      entry('runtime'),
    ]))).toEqual(['runtime', 'ui'])
  })

  it('leaves a request no row answers to the static assembly channel', () => {
    expect(ids(orderByModuleGraph([
      entry('consumer', { external: ['@deepseek-ai/cordis'] }),
      entry('other'),
    ]))).toEqual(['consumer', 'other'])
  })

  it('rejects a cycle and names the packages on it', () => {
    expect(() => orderByModuleGraph([
      entry('a', { external: ['b'] }),
      entry('b', { external: ['a'] }),
    ])).toThrow('client-modules: module graph cycle a -> b -> a')
  })

  it('rejects a row requesting its own package name', () => {
    expect(() => orderByModuleGraph([entry('solo', { external: ['solo'] })]))
      .toThrow('client-modules: "solo" requests module "solo" that it answers itself')
  })

  it('composes the served graph in module-graph order', () => {
    const consumerName = '@fixture/order-consumer'
    const dependencyName = '@fixture/order-dependency'
    writeBuiltPackage(consumerName, { external: [dependencyName] })
    writeBuiltPackage(dependencyName, {})
    expect(ids(construct([consumerName, dependencyName]).graph().entries))
      .toEqual([dependencyName, consumerName])
  })

  it('fails activation loud when scanned packages form a module cycle', () => {
    writeBuiltPackage('@fixture/cycle-a', { external: ['@fixture/cycle-b'] })
    writeBuiltPackage('@fixture/cycle-b', { external: ['@fixture/cycle-a'] })
    expect(() => construct(['@fixture/cycle-a', '@fixture/cycle-b']))
      .toThrow('module graph cycle @fixture/cycle-a -> @fixture/cycle-b -> @fixture/cycle-a')
  })
})

it('withdraws queued graph reconciliation when the owning service unloads', async () => {
  const { context, route } = constructWithRoute([], { contextBaseUrl: new URL('./', import.meta.url).href })
  await route
  const queue = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(() => {})
  emitLoaderEntryChange(context, '@fixture/retired')
  const pending = queue.mock.calls[0]?.[0]
  queue.mockRestore()
  expect(pending).toBeTypeOf('function')
  const loader = context.loader
  await context.fiber.dispose()
  const entries = vi.spyOn(loader, 'entries')
  pending?.()
  expect(entries).not.toHaveBeenCalled()
})
