// @vitest-environment jsdom
import { removeOwnedStyles } from '../src/client/entry-lifecycle.ts'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply, createClientModuleSystem, parseBootManifest,
  type BootModuleRow, type ClientBundleRegistration, type ClientModuleCreateOptions,
  type ClientModuleLoader, type ClientModuleLoaderTarget, type DshWindow,
} from '../src/client/index.ts'

const MODULES_ID = '@deepseek-ai/dsh-client-modules'

const comboUrl = (ids: readonly string[], rev: string): string =>
  `plugins/combo.js??${ids.map(id => `${id}/client.js`).join(',')}&rev=${rev}`
const chunkUrl = (id: string, fileName: string, rev = '0'): string =>
  `plugins/${id}/${fileName}?rev=${rev}`
const BOOTSTRAP_URL = comboUrl([MODULES_ID], 'bootstrap')
const APPLICATION_URL = comboUrl(['a', 'b'], 'application')
const win = globalThis as DshWindow
const bootstrapExports = { apply, createClientModuleSystem }

type Factory = ClientBundleRegistration['factory']

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete win.__ModuleLoader__
  for (const el of document.querySelectorAll('style, script')) el.remove()
})

const row = (id: string, fields: Partial<BootModuleRow> = {}): BootModuleRow =>
  ({
    id,
    url: comboUrl([id], '0'),
    initialUrl: id === MODULES_ID ? BOOTSTRAP_URL : APPLICATION_URL,
    rev: '0',
    inject: [],
    external: [],
    ...fields,
  })

interface Bench {
  loader: ClientModuleLoader
  target: ClientModuleLoaderTarget
  fetched: string[]
  gates: Map<string, () => void>
}

/** Build the page-global facade shape consumed by the module system. */
function registrationTarget(pending: ClientBundleRegistration[] = []): ClientModuleLoaderTarget {
  const pendingQueue = [...pending]
  const target: ClientModuleLoaderTarget = {
    mode: 'queue',
    pendingQueue,
    load: (registration) => { pendingQueue.push(registration) },
    create: options => createClientModuleSystem(target, {
      id: MODULES_ID,
      exports: bootstrapExports,
    }, options),
  }
  return target
}

/**
 * Loader over scripted bundles: load records the row URL, optionally waits on
 * a release callback, then registers the scripted factory through the window
 * sink (`null` scripts a bundle that never calls load).
 */
function bench(
  entries: BootModuleRow[],
  bundles: Record<string, Factory | null> = {},
  opts: {
    seed?: Record<string, unknown>
    gated?: string[]
    resolveAsset?: (reference: string) => string
    pending?: ClientBundleRegistration[]
    defaultTransport?: boolean
    chunks?: Record<string, Factory | null>
    /** Revision-specific chunk scripts, captured before any transport gate. */
    chunkBundles?: Record<string, Factory | null>
    /** Holds script-load completion after a chunk registers its factory. */
    afterChunkRegistration?: (url: string) => Promise<void>
    /** Remaining transport rejections per URL (the `<script>` error event). */
    transportFailures?: Record<string, number>
    /** URLs whose script loads but registers only the listed ids (a runtime throw after those registrations). */
    registerOnly?: Record<string, string[]>
    preloadedBundles?: ReadonlyMap<string, 'executed' | 'load-failed'>
    applicationBatches?: { url: string; entries: string[] }[]
  } = {},
): Bench {
  const fetched: string[] = []
  const gates = new Map<string, () => void>()
  const target = registrationTarget(opts.pending)
  win.__ModuleLoader__ = target
  const transportFailures = { ...opts.transportFailures }
  const loadBundle = async (url: string): Promise<void> => {
    fetched.push(url)
    const declaredChunk = opts.chunkBundles?.[url]
    if (opts.gated?.includes(url) === true) {
      await new Promise<void>((resolve) => { gates.set(url, resolve) })
    }
    if ((transportFailures[url] ?? 0) > 0) {
      transportFailures[url] = (transportFailures[url] as number) - 1
      throw new Error(`client-modules: bundle script ${url} failed to load`)
    }
    const sibling = /^plugins\/(.+)\/(client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js)\?rev=[^&]+$/.exec(url)
    if (sibling !== null) {
      const id = sibling[1] as string
      const chunk = sibling[2] as string
      const factory = opts.chunkBundles !== undefined && Object.hasOwn(opts.chunkBundles, url)
        ? declaredChunk : opts.chunks?.[`${id}/${chunk}`]
      if (factory != null) win.__ModuleLoader__?.load({ id, chunk, factory })
      await opts.afterChunkRegistration?.(url)
      return
    }
    const batchIds = opts.applicationBatches?.find(batch => batch.url === url)?.entries ?? (url === BOOTSTRAP_URL
      ? entries.filter(entry => entry.initialUrl === BOOTSTRAP_URL).map(entry => entry.id)
      : url === APPLICATION_URL
        ? entries.filter(entry => entry.initialUrl === APPLICATION_URL).map(entry => entry.id)
        : undefined)
    const parsed = new URL(url, 'http://dsh.invalid')
    const combo = parsed.search.startsWith('??') ? parsed.search.slice(2).split('&', 1)[0] : undefined
    const singleId = combo?.split(',').length === 1 && combo.endsWith('/client.js')
      ? combo.slice(0, -'/client.js'.length)
      : undefined
    const only = opts.registerOnly?.[url]
    for (const id of batchIds ?? (singleId === undefined ? [] : [singleId])) {
      if (only !== undefined && !only.includes(id)) continue
      const factory = bundles[id]
      if (factory != null) win.__ModuleLoader__?.load({ id, factory })
    }
  }
  const bootstrapEntries = entries.filter(entry => entry.initialUrl === BOOTSTRAP_URL).map(entry => entry.id)
  const applicationEntries = entries.filter(entry => entry.initialUrl === APPLICATION_URL).map(entry => entry.id)
  const batches = [
    ...(bootstrapEntries.length === 0 ? [] : [{
      phase: 'bootstrap' as const, url: BOOTSTRAP_URL, rev: 'bootstrap', entries: bootstrapEntries,
    }]),
    ...(opts.applicationBatches?.map((batch, index) => ({
      phase: 'application' as const, url: batch.url, rev: `application-${String(index)}`, entries: batch.entries,
    })) ?? (applicationEntries.length === 0 ? [] : [{
      phase: 'application' as const, url: APPLICATION_URL, rev: 'application', entries: applicationEntries,
    }])),
  ]
  const loader = target.create({
    boot: {
      rev: 'graph',
      entries: entries.map(({ initialUrl: _initialUrl, inject, external, ...entry }) => ({
        ...entry,
        ...(inject.length === 0 ? {} : { inject }),
        ...(external.length === 0 ? {} : { external }),
      })),
      batches,
    },
    staticModules: opts.seed ?? {},
    ...(opts.resolveAsset === undefined ? {} : { resolveAsset: opts.resolveAsset }),
    ...(opts.preloadedBundles === undefined ? {} : { preloadedBundles: opts.preloadedBundles }),
    ...(opts.defaultTransport === true ? {} : { loadBundle }),
  })
  return { loader, target, fetched, gates }
}

describe('Cordis plugin face', () => {
  it('rejects a Loader whose internal is absent or not a client module system', () => {
    for (const internal of [undefined, { version: 'worker' }]) {
      const ctx = new Context()
      ctx.provide('loader', { internal } as never)
      expect(() => { apply(ctx) }).toThrow('the Loader has no client module system')
    }
  })
})

describe('lazy CJS arrival', () => {
  it('materializes dependencies in graph order across independently arriving transport groups', async () => {
    const shared = comboUrl(['base', 'consumer'], 'shared')
    const optional = comboUrl(['optional'], 'optional')
    const executed: string[] = []
    const b = bench([
      row('base', { initialUrl: shared }),
      row('optional', { initialUrl: optional, external: ['base'] }),
      row('consumer', { initialUrl: shared, external: ['optional'] }),
    ], {
      base: () => {
        executed.push('base')
        return { value: 'base' }
      },
      optional: (require) => {
        const base = require('base') as { value: string }
        executed.push('optional')
        return { value: `${base.value}:optional` }
      },
      consumer: (require) => {
        const dependency = require('optional') as { value: string }
        executed.push('consumer')
        return dependency
      },
    }, { applicationBatches: [{ url: shared, entries: ['base', 'consumer'] }, { url: optional, entries: ['optional'] }] })
    expect(executed).toEqual([])
    await expect(b.loader.import('consumer', '', {})).resolves.toEqual({ value: 'base:optional' })
    expect(executed).toEqual(['base', 'optional', 'consumer'])
    expect(b.fetched).toEqual([shared, optional])
  })

  it('drains registrations queued by parser-blocking preload scripts into the same live facade', async () => {
    const b = bench([row('runtime')], {}, {
      pending: [{ id: 'runtime', factory: () => ({ marker: 'preloaded' }) }],
    })
    const exports = await b.loader.import('runtime', '', {})
    expect((exports as { marker: string }).marker).toBe('preloaded')
    expect(b.target.pendingQueue).toEqual([])
    expect(b.fetched).toEqual([])
    expect(win.__ModuleLoader__).toBe(b.target)
    expect(b.target.mode).toBe('live')
  })

  it('prefetch loads and registers but does not run the factory', async () => {
    const ran: string[] = []
    const b = bench([row('a')], { a: () => { ran.push('a'); return {} } })
    await b.loader.prefetch('a')
    expect(b.fetched).toEqual([APPLICATION_URL])
    expect(ran).toEqual([])
    expect(b.loader.loadCache.has('a')).toBe(false)
  })

  it('import materializes once and memoizes the exports', async () => {
    const ran: string[] = []
    const b = bench([row('a')], { a: () => { ran.push('a'); return { marker: 'a' } } })
    const first = await b.loader.import('a', '', {})
    const second = await b.loader.import('a', '', {})
    expect(first).toBe(second)
    expect((first as { marker: string }).marker).toBe('a')
    expect(ran).toEqual(['a'])
    expect(b.loader.loadCache.get('a')?.id).toBe('a')
  })

  it('import without prefetch loads, registers, and materializes in one call', async () => {
    const b = bench([row('a')], { a: () => ({ marker: 'direct' }) })
    const exports = await b.loader.import('a', '', {})
    expect((exports as { marker: string }).marker).toBe('direct')
    expect(b.fetched).toHaveLength(1)
  })

  it('registers declared dynamic requests before materializing their consumer', async () => {
    const b = bench([
      row('consumer', { external: ['provider/client', 'react'] }),
      row('provider'),
    ], {
      consumer: req => ({ provider: req('provider/client'), react: req('react') }),
      provider: () => ({ marker: 'provider' }),
    }, { seed: { react: { marker: 'react' } } })
    const exports = await b.loader.import('consumer', '', {}) as {
      provider: { marker: string }
      react: { marker: string }
    }
    expect(b.fetched).toEqual([APPLICATION_URL])
    expect(exports.provider.marker).toBe('provider')
    expect(exports.react.marker).toBe('react')
  })

  it('registers injected package factories before materializing a consumer', async () => {
    const b = bench([
      row('consumer', { inject: ['provider'] }),
      row('provider', { inject: ['consumer'] }),
    ], {
      consumer: req => ({ provider: req('provider/client') }),
      provider: () => ({ marker: 'provider' }),
    })
    const exports = await b.loader.import('consumer', '', {}) as { provider: { marker: string } }
    expect(b.fetched).toEqual([APPLICATION_URL])
    expect(exports.provider.marker).toBe('provider')
  })

  it('concurrent callers share one in-flight arrival and materialize once', async () => {
    const ran: string[] = []
    const url = APPLICATION_URL
    const b = bench([row('a')], { a: () => { ran.push('a'); return { marker: 'a' } } }, { gated: [url] })
    const first = b.loader.import('a', '', {})
    const second = b.loader.import('a', '', {})
    const third = b.loader.prefetch('a')
    b.gates.get(url)?.()
    const [s1, s2] = await Promise.all([first, second, third])
    expect(s1).toBe(s2)
    expect(b.fetched).toEqual([url])
    expect(ran).toEqual(['a'])
  })

  it('prefetch after registration is a no-op without invalidate', async () => {
    const b = bench([row('a')], { a: () => ({}) })
    await b.loader.prefetch('a')
    await b.loader.prefetch('a')
    expect(b.fetched).toHaveLength(1)
  })

  it('loads an on-demand chunk and lets it reuse its already loaded entry', async () => {
    const b = bench([row('a')], {
      a: req => ({ load: () => req.async('./client.terminal.js') }),
    }, {
      chunks: { 'a/client.terminal.js': request => ({ marker: 'terminal', owner: request('./client.js') }) },
    })
    const entry = await b.loader.import('a', '', {}) as { load: () => Promise<{ marker: string }> }
    expect(b.fetched).toEqual([APPLICATION_URL])

    const first = await entry.load()
    const second = await entry.load()
    expect(first).toBe(second)
    expect(first).toEqual({ marker: 'terminal', owner: entry })
    expect(b.fetched).toEqual([APPLICATION_URL, chunkUrl('a', 'client.terminal.js')])
  })

  it('loads a package-local chunk with the revision that invalidated its entry', async () => {
    const b = bench([row('a')], {
      a: req => ({ load: () => req.async('./client.terminal.js') }),
    }, {
      chunks: { 'a/client.terminal.js': () => ({ marker: 'terminal' }) },
    })
    const first = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    await first.load()

    b.loader.invalidate('a', 'rebuilt')
    const second = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    await second.load()
    expect(b.fetched).toEqual([
      APPLICATION_URL,
      chunkUrl('a', 'client.terminal.js'),
      comboUrl(['a'], 'rebuilt'),
      chunkUrl('a', 'client.terminal.js', 'rebuilt'),
    ])
  })

  it('answers a bare asynchronous request through the ordinary module import path', async () => {
    const b = bench([row('a'), row('b')], {
      a: req => ({ load: () => req.async('b') }),
      b: () => ({ marker: 'b' }),
    })
    const entry = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    await expect(entry.load()).resolves.toEqual({ marker: 'b' })
  })

  it('materializes a parser-preloaded chunk without another transport', async () => {
    const b = bench([row('a')], {
      a: req => ({ load: () => req.async('./client.preloaded.js') }),
    }, {
      pending: [{ id: 'a', chunk: 'client.preloaded.js', factory: () => ({ marker: 'preloaded' }) }],
    })
    const entry = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    await expect(entry.load()).resolves.toEqual({ marker: 'preloaded' })
    expect(b.fetched).toEqual([APPLICATION_URL])
  })

  it('shares one in-flight package-local chunk transport', async () => {
    const url = chunkUrl('a', 'client.terminal.js')
    const b = bench([row('a')], {
      a: req => ({ load: () => req.async('./client.terminal.js') }),
    }, {
      gated: [url],
      chunks: { 'a/client.terminal.js': () => ({ marker: 'terminal' }) },
    })
    const entry = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    const first = entry.load()
    const second = entry.load()
    expect(b.gates.has(url)).toBe(true)
    b.gates.get(url)?.()
    const [left, right] = await Promise.all([first, second])
    expect(left).toBe(right)
    expect(b.fetched.filter(fetched => fetched === url)).toHaveLength(1)
  })

  it('loads a published chunk at its executable revision', async () => {
    const revision = 'a'.repeat(64)
    const b = bench([row('a', { chunks: { 'client.terminal.js': revision } })], {
      a: req => ({ load: () => req.async('./client.terminal.js') }),
    }, { chunks: { 'a/client.terminal.js': () => ({ marker: 'terminal' }) } })
    const entry = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    await expect(entry.load()).resolves.toEqual({ marker: 'terminal' })
    expect(b.fetched.at(-1)).toBe(chunkUrl('a', 'client.terminal.js', revision))
  })

  it('rejects a relative chunk absent from its published table', async () => {
    const b = bench([row('a', { chunks: {} })], {
      a: req => ({ load: () => req.async('./client.terminal.js') }),
    })
    const entry = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    await expect(entry.load()).rejects.toThrow('absent from its owner\'s published chunk table')
    expect(b.fetched).toEqual([APPLICATION_URL])
  })

  it('uses the owner URL until a replacement revision has a matching graph chunk table', async () => {
    const b = bench([row('a', { chunks: { 'client.terminal.js': 'a'.repeat(64) } })], {
      a: req => ({ load: () => req.async('./client.terminal.js') }),
    }, { chunks: { 'a/client.terminal.js': () => ({ marker: 'replacement' }) } })
    const stale = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    b.loader.invalidate('a', 'replacement')
    await expect(stale.load()).resolves.toEqual({ marker: 'replacement' })
    expect(b.fetched.at(-1)).toBe(chunkUrl('a', 'client.terminal.js', 'replacement'))
  })

  it('settles an obsolete same-URL arrival before any waiter materializes replacement code', async () => {
    const revision = 'a'.repeat(64)
    const url = chunkUrl('a', 'client.terminal.js', revision)
    const gated = [url]
    let registered!: () => void
    const firstRegistration = new Promise<void>((resolve) => { registered = resolve })
    let finish!: () => void
    const finishFirstTransport = new Promise<void>((resolve) => { finish = resolve })
    let registrations = 0
    const materialize = vi.fn(() => ({ marker: 'current' }))
    const b = bench([row('a', { chunks: { 'client.terminal.js': revision } })], {
      a: req => ({ load: () => req.async('./client.terminal.js') }),
    }, {
      gated,
      chunks: { 'a/client.terminal.js': materialize },
      afterChunkRegistration: async () => {
        if (++registrations !== 1) return
        registered()
        await finishFirstTransport
      },
    })
    const old = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    const first = old.load()
    const second = old.load()
    b.gates.get(url)!()
    await firstRegistration
    b.loader.invalidate('a')
    const current = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    const third = current.load()
    const fourth = current.load()
    gated.length = 0
    finish()

    const results = await Promise.all([first, second, third, fourth])
    for (const result of results) expect(result).toBe(results[0])
    expect(await current.load()).toBe(results[0])
    expect(b.loader.loadCache.get('a/client.terminal.js')?.exports).toBe(results[0])
    expect(materialize).toHaveBeenCalledTimes(1)
    expect(b.fetched.filter(fetched => fetched === url)).toHaveLength(2)
  })

  it('does not publish changed-code leftovers from a delayed older chunk URL', async () => {
    const oldUrl = chunkUrl('a', 'client.terminal.js', 'a'.repeat(64))
    const nextUrl = chunkUrl('a', 'client.terminal.js', 'changed')
    const oldFactory = vi.fn(() => ({ marker: 'old' }))
    const nextFactory = vi.fn(() => ({ marker: 'new' }))
    const b = bench([row('a', { chunks: { 'client.terminal.js': 'a'.repeat(64) } })], {
      a: req => ({ load: () => req.async('./client.terminal.js') }),
    }, {
      gated: [oldUrl],
      chunkBundles: { [oldUrl]: oldFactory, [nextUrl]: nextFactory },
    })
    const old = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    const oldLoad = old.load()
    b.loader.invalidate('a', 'changed')
    const current = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    const newLoad = current.load()
    expect(b.fetched).not.toContain(nextUrl)
    b.gates.get(oldUrl)!()
    const [left, right] = await Promise.all([oldLoad, newLoad])
    expect(left).toBe(right)
    expect(right).toEqual({ marker: 'new' })
    expect(oldFactory).not.toHaveBeenCalled()
    expect(nextFactory).toHaveBeenCalledTimes(1)
    expect(await current.load()).toBe(right)
  })

  it('uses a pending replacement revision for a stale entry closure', async () => {
    const b = bench([row('a')], {
      a: req => ({ load: () => req.async('./client.terminal.js') }),
    }, {
      chunks: { 'a/client.terminal.js': () => ({ marker: 'terminal' }) },
    })
    const stale = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    b.loader.invalidate('a', 'rebuilt')
    await stale.load()
    expect(b.fetched.at(-1)).toBe(chunkUrl('a', 'client.terminal.js', 'rebuilt'))
  })

  it('discards a chunk that arrives after its owner generation was invalidated', async () => {
    const staleUrl = chunkUrl('a', 'client.terminal.js')
    const b = bench([row('a')], {
      a: req => ({ load: () => req.async('./client.terminal.js') }),
    }, {
      gated: [staleUrl],
      chunks: { 'a/client.terminal.js': () => ({ marker: 'terminal' }) },
    })
    const staleEntry = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    const staleLoad = staleEntry.load()
    expect(b.gates.has(staleUrl)).toBe(true)
    b.loader.invalidate('a', 'rebuilt')
    await b.loader.import('a', '', {})
    b.gates.get(staleUrl)?.()

    await expect(staleLoad).resolves.toEqual({ marker: 'terminal' })
    expect(b.fetched).toContain(chunkUrl('a', 'client.terminal.js', 'rebuilt'))
  })
})

describe('bundle arrival recovery', () => {
  const single = (id: string): string => comboUrl([id], '0')

  it('retries a batch once after a transport failure and shares the retry across its rows', async () => {
    const b = bench([row('a'), row('b')], { a: () => ({ a: 1 }), b: () => ({ b: 2 }) }, {
      transportFailures: { [APPLICATION_URL]: 1 },
    })
    const [a, c] = await Promise.all([b.loader.import('a', '', {}), b.loader.import('b', '', {})])
    expect(a).toEqual({ a: 1 })
    expect(c).toEqual({ b: 2 })
    expect(b.fetched).toEqual([APPLICATION_URL, APPLICATION_URL])
  })

  it('falls back to each missing row\'s one-resource URL when the batch keeps failing, without re-fetching the batch per row', async () => {
    const b = bench([row('a'), row('b')], { a: () => ({ a: 1 }), b: () => ({ b: 2 }) }, {
      transportFailures: { [APPLICATION_URL]: 5 },
    })
    const [a, c] = await Promise.all([b.loader.import('a', '', {}), b.loader.import('b', '', {})])
    expect(a).toEqual({ a: 1 })
    expect(c).toEqual({ b: 2 })
    // Two attempts on the batch URL, then one request per missing row.
    expect(b.fetched.filter(url => url === APPLICATION_URL)).toHaveLength(2)
    expect(b.fetched.slice(2).sort()).toEqual([single('a'), single('b')].sort())
  })

  it('does not re-execute a batch that loaded without registering; the missing row loads alone', async () => {
    const b = bench([row('a')], { a: () => ({ a: 1 }) }, { registerOnly: { [APPLICATION_URL]: [] } })
    expect(await b.loader.import('a', '', {})).toEqual({ a: 1 })
    expect(b.fetched).toEqual([APPLICATION_URL, single('a')])
  })

  it('after a partially registering batch, loads only the missing row and never duplicates the registered one', async () => {
    const b = bench([row('a'), row('b')], { a: () => ({ a: 1 }), b: () => ({ b: 2 }) }, {
      registerOnly: { [APPLICATION_URL]: ['a'] },
    })
    expect(await b.loader.import('b', '', {})).toEqual({ b: 2 })
    expect(b.fetched).toEqual([APPLICATION_URL, single('b')])
    expect(await b.loader.import('a', '', {})).toEqual({ a: 1 })
    expect(b.fetched).toHaveLength(2)
  })

  it('loads only missing rows from a batch executed by the entry document', async () => {
    const b = bench([row('a'), row('b')], { a: () => ({ a: 1 }), b: () => ({ b: 2 }) }, {
      pending: [{ id: 'a', factory: () => ({ a: 1 }) }],
      preloadedBundles: new Map([[APPLICATION_URL, 'executed']]),
    })
    expect(await b.loader.import('b', '', {})).toEqual({ b: 2 })
    expect(await b.loader.import('a', '', {})).toEqual({ a: 1 })
    expect(b.fetched).toEqual([single('b')])
  })

  it('uses the original batch URL once more after a failed speculative request', async () => {
    const b = bench([row('a'), row('b')], { a: () => ({ a: 1 }), b: () => ({ b: 2 }) }, {
      preloadedBundles: new Map([[APPLICATION_URL, 'load-failed']]),
      transportFailures: { [APPLICATION_URL]: 1 },
    })
    await expect(Promise.all([b.loader.import('a', '', {}), b.loader.import('b', '', {})])).resolves.toEqual([{ a: 1 }, { b: 2 }])
    expect(b.fetched).toHaveLength(3)
    expect(b.fetched[0]).toBe(APPLICATION_URL)
    expect(b.fetched.slice(1).sort()).toEqual([single('a'), single('b')].sort())
  })

  it('never re-executes a batch that already ran, even when its first importer was one of the rows it did register', async () => {
    const b = bench([row('a'), row('b')], { a: () => ({ a: 1 }), b: () => ({ b: 2 }) }, {
      registerOnly: { [APPLICATION_URL]: ['a'] },
    })
    expect(await b.loader.import('a', '', {})).toEqual({ a: 1 })
    expect(b.fetched).toEqual([APPLICATION_URL])
    expect(await b.loader.import('b', '', {})).toEqual({ b: 2 })
    expect(b.fetched).toEqual([APPLICATION_URL, single('b')])
  })

  it('concurrent importers share one batch execution and recover each missing row without duplicate registration', async () => {
    const b = bench([row('a'), row('b'), row('c')], {
      a: () => ({ a: 1 }), b: () => ({ b: 2 }), c: () => ({ c: 3 }),
    }, { registerOnly: { [APPLICATION_URL]: ['a'] } })
    const [a, bResult, cResult] = await Promise.all([
      b.loader.import('a', '', {}), b.loader.import('b', '', {}), b.loader.import('c', '', {}),
    ])
    expect(a).toEqual({ a: 1 })
    expect(bResult).toEqual({ b: 2 })
    expect(cResult).toEqual({ c: 3 })
    // The batch ran once; 'a' registered from it; 'b' and 'c' each fell back
    // to their one-resource URL — 'a' was never registered a second time.
    expect(b.fetched.slice(0, 1)).toEqual([APPLICATION_URL])
    expect(b.fetched.slice(1).sort()).toEqual([single('b'), single('c')].sort())
  })

  it('reports every attempt when the one-resource fallback fails too', async () => {
    const b = bench([row('a')], { a: () => ({ a: 1 }) }, {
      transportFailures: { [APPLICATION_URL]: 2, [single('a')]: 1 },
    })
    const failure: unknown = await b.loader.import('a', '', {}).then(() => undefined, (error: unknown) => error)
    if (!(failure instanceof Error)) throw new Error('import resolved')
    expect(failure.message).toContain('could not load "a"')
    const batchAttempts = failure.message.split(`${APPLICATION_URL}: client-modules: bundle script`).length - 1
    expect(batchAttempts).toBe(2)
    expect(failure.message).toContain(`${single('a')}: client-modules: bundle script`)
    expect(b.fetched).toEqual([APPLICATION_URL, APPLICATION_URL, single('a')])
    // The failed batch is not replayed, but its one-resource URL stays
    // retryable: a later import succeeds without requesting the batch again.
    expect(await b.loader.import('a', '', {})).toEqual({ a: 1 })
    expect(b.fetched).toEqual([APPLICATION_URL, APPLICATION_URL, single('a'), single('a')])
  })

  it('a one-resource URL that fails stays retryable on the next import instead of being remembered as a failed batch', async () => {
    const reloadUrl = comboUrl(['a'], '1')
    const b = bench([row('a')], { a: () => ({ a: 1 }) }, { transportFailures: { [reloadUrl]: 2 } })
    expect(await b.loader.import('a', '', {})).toEqual({ a: 1 })
    b.loader.invalidate('a', '1')
    await expect(b.loader.import('a', '', {})).rejects.toThrow('could not load "a"')
    expect(await b.loader.import('a', '', {})).toEqual({ a: 1 })
    expect(b.fetched).toEqual([APPLICATION_URL, reloadUrl, reloadUrl, reloadUrl])
  })
})

describe('require resolution', () => {
  it('a factory requiring a registered-but-unmaterialized module materializes it recursively', async () => {
    const order: string[] = []
    const b = bench([row('a'), row('b')], {
      a: (req) => {
        order.push('a')
        const dep = req('b/client') as { helper: string }
        return { got: dep.helper }
      },
      b: () => { order.push('b'); return { helper: 'from-b' } },
    })
    await b.loader.prefetch('a')
    await b.loader.prefetch('b')
    const exports = await b.loader.import('a', '', {})
    expect((exports as { got: string }).got).toBe('from-b')
    expect(order).toEqual(['a', 'b'])
    expect(b.loader.loadCache.get('a')?.edges.has('b/client')).toBe(true)
    expect(b.loader.loadCache.has('b')).toBe(true)
  })

  it('require prefers the platform seed word over the module table', async () => {
    const react = { marker: 'react' }
    const b = bench([row('a')], {
      a: req => ({ dep: req('react') }),
    }, { seed: { react } })
    const exports = await b.loader.import('a', '', {})
    expect((exports as { dep: unknown }).dep).toBe(react)
    expect(await b.loader.import('react', '', {})).toBe(react)
    expect(b.loader.loadCache.has('react')).toBe(false)
  })

  it('require answers an already-materialized module from the cache', async () => {
    let built = 0
    const b = bench([row('a'), row('c')], {
      a: req => ({ dep: req('c') }),
      c: () => { built += 1; return { marker: 'c' } },
    })
    const c = await b.loader.import('c', '', {})
    const a = await b.loader.import('a', '', {})
    expect((a as { dep: unknown }).dep).toBe(c)
    expect(built).toBe(1)
  })

  it('a require that misses the module table is loud', async () => {
    const b = bench([row('a')], { a: req => ({ dep: req('ghost') }) })
    await expect(b.loader.import('a', '', {})).rejects.toThrow('require("ghost") missed the module table')
  })

  it('a require cycle is fatal', async () => {
    const b = bench([row('a'), row('b')], {
      a: req => ({ dep: req('b') }),
      b: req => ({ dep: req('a') }),
    })
    await b.loader.prefetch('b')
    await expect(b.loader.import('a', '', {})).rejects.toThrow('require cycle through "a"')
  })
})

describe('bootstrap module', () => {
  it('caches the materialized modules exports under the package id and /client alias', async () => {
    const b = bench([
      row('consumer', { external: [`${MODULES_ID}/client`] }),
      row(MODULES_ID),
    ], {
      consumer: req => ({ dep: req(`${MODULES_ID}/client`) }),
    })
    await b.loader.prefetch(MODULES_ID)
    const exports = await b.loader.import('consumer', '', {}) as { dep: unknown }
    expect(exports.dep).toBe(bootstrapExports)
    expect(await b.loader.import(`${MODULES_ID}/client`, '', {})).toBe(bootstrapExports)
    expect(b.fetched).toEqual([APPLICATION_URL])
  })

  it('publishes the module system attached to its own Loader', () => {
    const a = bench([])
    const b = bench([])
    const ctxA = new Context()
    const ctxB = new Context()
    ctxA.reflect.provide('loader', { internal: a.loader })
    ctxB.reflect.provide('loader', { internal: b.loader })

    apply(ctxA)
    apply(ctxB)

    expect(ctxA.modules).toBe(a.loader)
    expect(ctxB.modules).toBe(b.loader)
  })

  it('rejects a second queued registration for the bootstrap id', () => {
    expect(() => bench([], {}, {
      pending: [{ id: `${MODULES_ID}/client`, factory: () => ({}) }],
    })).toThrow(`duplicate factory registration for "${MODULES_ID}/client"`)
  })
})

describe('failure modes', () => {
  it('duplicate factory registration is loud', () => {
    bench([])
    win.__ModuleLoader__?.load({ id: 'x', factory: () => ({}) })
    expect(() => win.__ModuleLoader__?.load({ id: 'x', factory: () => ({}) }))
      .toThrow('duplicate factory registration for "x"')
  })

  it('rejects malformed and duplicate chunk registrations', () => {
    const b = bench([])
    expect(() => { b.target.load({ id: 'a', chunk: '../bad.js', factory: () => ({}) }) })
      .toThrow('invalid package-local chunk "../bad.js"')
    b.target.load({ id: 'a', chunk: 'client.terminal.js', factory: () => ({}) })
    expect(() => { b.target.load({ id: 'a', chunk: 'client.terminal.js', factory: () => ({}) }) })
      .toThrow('duplicate factory registration for "a/client.terminal.js"')
  })

  it('rejects malformed relative chunk requests', async () => {
    const b = bench([row('a')], {
      a: req => ({ load: () => req.async('./terminal.js') }),
    })
    const entry = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    await expect(entry.load()).rejects.toThrow('invalid relative chunk request "./terminal.js"')
  })

  it('rejects a chunk request from a manually registered owner outside the boot graph', async () => {
    const b = bench([])
    b.target.load({
      id: 'orphan',
      factory: req => ({ load: () => req.async('./client.terminal.js') }),
    })
    const entry = await b.loader.import('orphan', '', {}) as { load: () => Promise<unknown> }
    await expect(entry.load()).rejects.toThrow('chunk owner "orphan" is not a boot graph entry')
  })

  it('rejects a graph row whose one-resource URL cannot address sibling chunks', async () => {
    const b = bench([row('a', { url: 'plugins/a/client.js?rev=0' })], {
      a: req => ({ load: () => req.async('./client.terminal.js') }),
    })
    const entry = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    await expect(entry.load()).rejects.toThrow('cannot resolve chunk "client.terminal.js"')
  })

  it('rejects a chunk script that does not register its generated id', async () => {
    const b = bench([row('a')], {
      a: req => ({ load: () => req.async('./client.missing.js') }),
    })
    const entry = await b.loader.import('a', '', {}) as { load: () => Promise<unknown> }
    await expect(entry.load()).rejects.toThrow('loaded without registering "a/client.missing.js"')
  })

  it('a bundle that never registers its id is loud', async () => {
    const b = bench([row('a')], { a: null })
    await expect(b.loader.import('a', '', {})).rejects.toThrow('without registering "a"')
  })

  it('an unknown import specifier is loud', async () => {
    const b = bench([])
    await expect(b.loader.import('nope', '', {})).rejects.toThrow('cannot resolve "nope"')
  })

  it('an unknown prefetch id is loud', async () => {
    const b = bench([])
    await expect(b.loader.prefetch('nope')).rejects.toThrow('prefetch("nope") — not a graph entry')
  })

  it('a duplicate graph entry is loud at construction', () => {
    expect(() => bench([row('a'), row('a')])).toThrow('duplicate graph entry "a"')
  })

  it('a module arrival cycle is loud even if a malformed host graph reaches the browser', async () => {
    const b = bench([
      row('a', { external: ['b'] }),
      row('b', { external: ['a'] }),
    ])
    await expect(b.loader.prefetch('a')).rejects.toThrow('module arrival cycle a -> b -> a')
  })

  it('double boot is loud', () => {
    const b = bench([])
    const options: ClientModuleCreateOptions = {
      boot: { rev: 'graph', entries: [], batches: [] },
      staticModules: {},
    }
    expect(() => b.target.create(options)).toThrow('create called after module-system boot')
  })
})

describe('boot manifest wire', () => {
  it('carries optional chunk revisions and rejects malformed chunk tables', () => {
    const wire = {
      rev: 'graph', entries: [{ id: 'a', url: '/a', rev: '1', chunks: { 'client.lazy.js': 'a'.repeat(64) } }],
      batches: [{ phase: 'application', url: '/batch.js', rev: 'batch', entries: ['a'] }],
    }
    expect(parseBootManifest(wire).modules[0]!.chunks).toEqual(wire.entries[0]!.chunks)
    for (const chunks of [
      null, [], 'bad', { '../client.lazy.js': 'a'.repeat(64) }, { 'client.lazy.js': 'bad' }, { 'client.lazy.js': 3 },
    ]) {
      expect(() => parseBootManifest({ ...wire, entries: [{ ...wire.entries[0], chunks }] })).toThrow('chunks')
    }
  })

  it('rejects isolation requests before any package is evaluated in the shared document', () => {
    const graph = (isolation: string | null) => ({
      rev: 'graph',
      entries: [{ id: 'a', url: '/a', rev: '1', isolation }],
      batches: [{ phase: 'application', url: '/batch.js', rev: 'batch', entries: ['a'] }],
    })
    expect(parseBootManifest(graph(null)).modules).toHaveLength(1)
    for (const mode of ['script', 'style', 'scriptandstyle', 'unknown']) {
      expect(() => parseBootManifest(graph(mode))).toThrow('unsupported client isolation')
    }
  })

  it('normalizes absent shared-module fields and carries the declared ones', () => {
    const manifest = parseBootManifest({
      rev: 'graph',
      entries: [
        { id: 'a', url: 'plugins/a/client.js', rev: '1', inject: ['b'] },
        { id: 'b', url: 'plugins/b/client.js', rev: '2', external: ['react'] },
      ],
      batches: [{ phase: 'application', url: 'batch.js', rev: 'batch', entries: ['a', 'b'] }],
    })
    expect(manifest.modules).toEqual([
      { id: 'a', url: 'plugins/a/client.js', initialUrl: 'batch.js', rev: '1', inject: ['b'], external: [] },
      { id: 'b', url: 'plugins/b/client.js', initialUrl: 'batch.js', rev: '2', inject: [], external: ['react'] },
    ])
  })

  it('keeps bootstrap and transitive dependencies required and splits legacy mixed application batches', () => {
    const wire = {
      rev: 'graph',
      entries: [
        { id: 'bootstrap', url: '/bootstrap.js', rev: '1', optional: true, inject: ['adapter'] },
        { id: 'adapter', url: '/adapter.js', rev: '1', optional: true, external: ['common/client'] },
        { id: 'common', url: '/common.js', rev: '1', optional: true },
        { id: 'chat', url: '/chat.js', rev: '1' },
        { id: 'extra', url: '/extra.js', rev: '1', optional: true, immediately: true },
      ],
      batches: [
        { phase: 'bootstrap', url: '/boot.js', rev: '1', entries: ['bootstrap'] },
        { phase: 'application', url: '/app.js', rev: '1', entries: ['adapter', 'common', 'chat', 'extra'] },
      ],
    }
    const manifest = parseBootManifest(wire)
    expect(manifest.plugins.filter(row => row.optional).map(row => row.id)).toEqual(['extra'])
    expect(manifest.modules.map(row => row.initialUrl)).toEqual([
      '/boot.js', '/adapter.js', '/common.js', '/chat.js', '/extra.js',
    ])
    expect(() => parseBootManifest({ ...wire, entries: [{ ...wire.entries[0], optional: 'yes' }] }))
      .toThrow('optional must be a boolean')
  })

  it('rejects a non-array external', () => {
    expect(() => parseBootManifest({
      rev: 'graph',
      entries: [{ id: 'a', url: '/a', rev: '1', external: 'react' }],
      batches: [{ phase: 'application', url: '/batch.js', rev: 'batch', entries: ['a'] }],
    })).toThrow('client-modules: boot manifest entry "a" external must be a string array')
  })

  it('requires the batch table', () => {
    expect(() => parseBootManifest({ rev: 'graph', entries: [] }))
      .toThrow('client-modules: boot manifest batches must be an array')
  })

  it('rejects malformed batch phases', () => {
    const entry = { id: 'a', url: '/a.js', rev: '1' }
    expect(() => parseBootManifest({ rev: 'graph', entries: [entry], batches: [null] }))
      .toThrow('client-modules: boot manifest batch is not an object')
    expect(() => parseBootManifest({
      rev: 'graph', entries: [entry], batches: [{ phase: 'idle', url: '/b.js', rev: 'b', entries: ['a'] }],
    })).toThrow('boot manifest batch phase must be "bootstrap" or "application"')
  })

  it('rejects duplicate batch URLs', () => {
    expect(() => parseBootManifest({
      rev: 'graph',
      entries: [
        { id: 'a', url: '/a.js', rev: '1' },
        { id: 'b', url: '/b.js', rev: '2' },
      ],
      batches: [
        { phase: 'application', url: '/combo.js', rev: '1', entries: ['a'] },
        { phase: 'application', url: '/combo.js', rev: '2', entries: ['b'] },
      ],
    })).toThrow('boot manifest carries duplicate batch URL "/combo.js"')
  })

  it('allows several batches in one scheduling phase', () => {
    const manifest = parseBootManifest({
      rev: 'graph',
      entries: [
        { id: 'a', url: '/a.js', rev: '1' },
        { id: 'b', url: '/b.js', rev: '2' },
      ],
      batches: [
        { phase: 'application', url: '/b.js', rev: '1', entries: ['a'] },
        { phase: 'application', url: '/c.js', rev: '2', entries: ['b'] },
      ],
    })
    expect(manifest.modules.map(row => row.initialUrl)).toEqual(['/b.js', '/c.js'])
  })

  it('requires complete batch fields and non-empty entries', () => {
    const entry = { id: 'a', url: '/a.js', rev: '1' }
    expect(() => parseBootManifest({
      rev: 'graph', entries: [entry], batches: [{ phase: 'application', entries: ['a'] }],
    })).toThrow('boot manifest application batch must carry string url/rev')
    expect(() => parseBootManifest({
      rev: 'graph', entries: [entry], batches: [{ phase: 'application', url: '/b.js', rev: 'b', entries: [] }],
    })).toThrow('boot manifest application batch entries must be a non-empty string array')
  })

  it('requires a one-to-one batch assignment over graph entries', () => {
    const entries = [
      { id: 'a', url: '/a.js', rev: '1' },
      { id: 'b', url: '/b.js', rev: '2' },
    ]
    expect(() => parseBootManifest({
      rev: 'graph',
      entries,
      batches: [{ phase: 'application', url: '/batch.js', rev: 'b', entries: ['ghost'] }],
    })).toThrow('boot manifest application batch names unknown entry "ghost"')
    expect(() => parseBootManifest({
      rev: 'graph',
      entries,
      batches: [
        { phase: 'bootstrap', url: '/boot.js', rev: 'boot', entries: ['a'] },
        { phase: 'application', url: '/batch.js', rev: 'app', entries: ['a', 'b'] },
      ],
    })).toThrow('boot manifest entry "a" belongs to more than one batch')
    expect(() => parseBootManifest({
      rev: 'graph',
      entries,
      batches: [{ phase: 'application', url: '/batch.js', rev: 'b', entries: ['a'] }],
    })).toThrow('boot manifest entry "b" belongs to no initial-load batch')
  })
})

describe('HMR reset', () => {
  it('invalidate drops the factory and record so the module reloads and re-registers', async () => {
    let generation = 0
    const b = bench([row('a')], { a: () => ({ generation: ++generation }) })
    const first = await b.loader.import('a', '', {})
    b.loader.invalidate('a', '1')
    expect(b.loader.loadCache.has('a')).toBe(false)
    await b.loader.prefetch('a')
    const second = await b.loader.import('a', '', {})
    expect(b.fetched).toEqual([APPLICATION_URL, comboUrl(['a'], '1')])
    expect((first as { generation: number }).generation).toBe(1)
    expect((second as { generation: number }).generation).toBe(2)
  })

  it('preserves an absolute combo endpoint when applying the rebuilt revision', async () => {
    const b = bench([
      row('a', { url: 'https://plugins.example.test/plugins/combo.js??a/client.js&rev=0' }),
    ], { a: () => ({}) })
    await b.loader.import('a', '', {})
    b.loader.invalidate('a', 'next')
    await b.loader.prefetch('a')
    expect(b.fetched.at(-1)).toBe('https://plugins.example.test/plugins/combo.js??a/client.js&rev=next')
  })

  it('preserves a protocol-relative combo endpoint when applying the rebuilt revision', async () => {
    const b = bench([
      row('a', { url: '//plugins.example.test/plugins/combo.js??a/client.js&rev=0' }),
    ], { a: () => ({}) })
    await b.loader.import('a', '', {})
    b.loader.invalidate('a', 'next')
    await b.loader.prefetch('a')
    expect(b.fetched.at(-1)).toBe('//plugins.example.test/plugins/combo.js??a/client.js&rev=next')
  })

  it('uses the current plugin revision when a graph-row invalidation omits an override', async () => {
    const b = bench([row('a')], { a: () => ({}) })
    await b.loader.import('a', '', {})
    b.loader.invalidate('a')
    await b.loader.prefetch('a')
    expect(b.fetched).toEqual([APPLICATION_URL, comboUrl(['a'], '0')])
  })
})

describe('style claiming', () => {
  it('resolves assets only on materialization and deduplicates legacy and deferred sheets per package', async () => {
    const meta = vi.fn(() => ({ stylesheets: {
      'theme.css': { text: ({ asset }: { asset: (url: string) => string }) => 'a { background: url(' + asset('icon.svg') + ') }' },
      'old.css': { text: () => 'duplicate' },
    } }))
    const b = bench([row('a')], {}, {
      pending: [{ id: 'a', factory: require => ({ url: require.asset('icon.svg') }), meta }],
      resolveAsset: url => '/assets/' + url,
    })
    expect(meta).not.toHaveBeenCalled()
    const old = document.createElement('style')
    old.dataset.plugin = 'a'
    old.dataset.pluginCss = 'a/old.css'
    document.head.appendChild(old)
    expect(await b.loader.import('a', '', {})).toEqual({ url: '/assets/icon.svg' })
    await b.loader.import('a', '', {})
    expect(meta).toHaveBeenCalledTimes(1)
    expect(document.querySelectorAll('style[data-plugin="a"]')).toHaveLength(2)
    expect(document.querySelector('style[data-path="theme.css"]')?.textContent).toContain('/assets/icon.svg')
    removeOwnedStyles('a')
    expect(document.querySelector('style[data-plugin="a"]')).toBeNull()
  })

  it('removes partial stylesheet metadata on failure without touching other owners', async () => {
    const other = document.createElement('style')
    other.dataset.plugin = 'b'
    document.head.appendChild(other)
    const b = bench([row('a')], {}, {
      pending: [{ id: 'a', factory: () => ({}), meta: () => ({ stylesheets: {
        'first.css': { text: ({ asset }) => asset('style') },
        'last.css': { text: () => { throw new Error('resource unavailable') } },
      } }) }],
    })
    await expect(b.loader.import('a', '', {})).rejects.toThrow('resource unavailable')
    expect([...document.querySelectorAll('style')]).toEqual([other])
    expect(b.loader.loadCache.has('a')).toBe(false)
  })

  it('claims untagged style tags for the materializing plugin and inventories owned css ids', async () => {
    const foreign = document.createElement('style')
    foreign.setAttribute('data-plugin', 'other')
    document.head.appendChild(foreign)
    const b = bench([row('a')], {
      a: () => {
        document.head.appendChild(document.createElement('style'))
        const tagged = document.createElement('style')
        tagged.setAttribute('data-plugin', 'a')
        tagged.setAttribute('data-plugin-css', 'sheet-1')
        document.head.appendChild(tagged)
        return {}
      },
    })
    await b.loader.import('a', '', {})
    expect(b.loader.loadCache.get('a')?.styles).toEqual(['a', 'sheet-1'])
    expect(document.querySelectorAll('style[data-plugin="a"]')).toHaveLength(2)
    expect(foreign.getAttribute('data-plugin')).toBe('other')
  })

  it('rolls back only styles created by a failed chunk and retains cached siblings', async () => {
    const sheet = (name: string, owner?: string) => {
      const style = document.createElement('style')
      style.setAttribute('data-plugin-css', name)
      if (owner !== undefined) style.setAttribute('data-plugin', owner)
      document.head.appendChild(style)
      return style
    }
    const foreign = sheet('other', 'b')
    const untouched = sheet('page')
    const b = bench([row('a')], {
      a: (req) => {
        sheet('entry', 'a')
        return { load: (name: string) => req.async(`./client.${name}.js`) }
      },
    }, { chunks: {
      'a/client.healthy.js': () => { sheet('healthy'); return {} },
      'a/client.optional.js': () => {
        sheet('tagged', 'a')
        sheet('dependency', 'b')
        sheet('unclaimed')
        throw new Error('unavailable')
      },
    } })
    const entry = await b.loader.import('a', '', {}) as { load: (name: string) => Promise<unknown> }
    const sibling = await entry.load('healthy')
    await expect(entry.load('optional')).rejects.toThrow('unavailable')
    expect(await entry.load('healthy')).toBe(sibling)
    expect(Array.from(document.querySelectorAll('style'), el => el.getAttribute('data-plugin-css')))
      .toEqual(['other', 'page', 'entry', 'healthy', 'dependency'])
    removeOwnedStyles('a')
    expect(Array.from(document.querySelectorAll('style'))).toEqual([
      foreign, untouched, document.querySelector('style[data-plugin-css="dependency"]'),
    ])
  })

  it('materialization without a document skips the style inventory', async () => {
    const b = bench([row('a')], { a: () => ({}) })
    vi.stubGlobal('document', undefined)
    try {
      await b.loader.import('a', '', {})
      removeOwnedStyles('a')
    } finally {
      vi.unstubAllGlobals()
    }
    expect(b.loader.loadCache.get('a')?.styles).toEqual([])
  })
})

describe('default transport seam', () => {
  it('loads through an external classic script and removes the settled node', async () => {
    const append = vi.spyOn(document.head, 'append').mockImplementation((...nodes) => {
      const script = nodes[0]
      if (!(script instanceof HTMLScriptElement)) throw new Error('expected script node')
      expect(script.async).toBe(true)
      expect(script.fetchPriority).not.toBe('low')
      expect(script.getAttribute('src')).toBe(APPLICATION_URL)
      queueMicrotask(() => {
        win.__ModuleLoader__?.load({ id: 'dee', factory: () => ({ marker: 'via-script' }) })
        script.dispatchEvent(new Event('load'))
      })
    })
    const b = bench([row('dee')], {}, { defaultTransport: true })
    const exports = await b.loader.import('dee', '', {})
    expect((exports as { marker: string }).marker).toBe('via-script')
    expect(append).toHaveBeenCalledOnce()
    expect([...document.querySelectorAll('script')]).toEqual([])
  })

  it('sets low priority only on the optional entry, keeping on-demand chunks at browser priority', async () => {
    const requests: { url: string | null; lowPriority: boolean }[] = []
    const url = comboUrl(['extra'], '1')
    vi.spyOn(document.head, 'append').mockImplementation((...nodes) => {
      const script = nodes[0]
      if (!(script instanceof HTMLScriptElement)) throw new Error('expected script node')
      const src = script.getAttribute('src')
      requests.push({ url: src, lowPriority: script.fetchPriority === 'low' })
      queueMicrotask(() => {
        win.__ModuleLoader__?.load({
          id: 'extra', ...(src === url ? {} : { chunk: 'client.detail.js' }),
          factory: require => ({ open: () => require.async('./client.detail.js') }),
        })
        script.dispatchEvent(new Event('load'))
      })
    })
    const b = bench([row('extra', { optional: true, initialUrl: url })], {}, {
      defaultTransport: true, applicationBatches: [{ url, entries: ['extra'] }],
    })
    const entry = await b.loader.import('extra', '', {}) as { open: () => Promise<unknown> }
    await entry.open()
    expect(requests).toEqual([
      { url, lowPriority: true }, { url: chunkUrl('extra', 'client.detail.js'), lowPriority: false },
    ])
  })

  it('removes cancelled classic scripts and ignores registration from a detached script', async () => {
    const url = comboUrl(['extra'], '1')
    const b = bench([row('extra', { optional: true, initialUrl: url })], {}, {
      defaultTransport: true, applicationBatches: [{ url, entries: ['extra'] }],
    })
    const controller = new AbortController()
    const arrival = b.loader.prefetch('extra', controller.signal)
    const stale = document.querySelector('script')
    expect(stale).not.toBeNull()
    controller.abort()
    await expect(arrival).rejects.toMatchObject({ name: 'AbortError' })
    expect(stale?.isConnected).toBe(false)
    const current = vi.spyOn(document, 'currentScript', 'get').mockReturnValue(stale)
    win.__ModuleLoader__?.load({ id: 'extra', factory: () => ({ revision: 'stale' }) })
    current.mockRestore()
    const fresh = b.loader.import('extra', '', {})
    const script = document.querySelector('script')
    expect(script).not.toBeNull()
    win.__ModuleLoader__?.load({ id: 'extra', factory: () => ({ revision: 'fresh' }) })
    script?.dispatchEvent(new Event('load'))
    await expect(fresh).resolves.toEqual({ revision: 'fresh' })
  })

  it('a script load failure is loud and removes the node', async () => {
    vi.spyOn(document.head, 'append').mockImplementation((...nodes) => {
      const script = nodes[0]
      if (!(script instanceof HTMLScriptElement)) throw new Error('expected script node')
      queueMicrotask(() => { script.dispatchEvent(new Event('error')) })
    })
    const b = bench([row('dee')], {}, { defaultTransport: true })
    await expect(b.loader.prefetch('dee')).rejects.toThrow(
      `bundle script ${APPLICATION_URL} failed to load`,
    )
    expect([...document.querySelectorAll('script')]).toEqual([])
  })
})


it('rejects invalid revision URLs and keeps bootstrap exports pinned under invalidation', () => {
  const b = bench([row(MODULES_ID), row('a', { url: '/unrevisioned' })])
  b.loader.invalidate(MODULES_ID)
  expect(b.loader.loadCache.get(MODULES_ID)?.exports).toBe(bootstrapExports)
  expect(() =>{  b.loader.invalidate('a', 'next') }).toThrow('has no revision')
})

it('prefetch skips platform requests, cached dependencies and absent optional inject rows', async () => {
  const b = bench([
    row('a'),
    row('b', { external: ['platform', 'a/client'], inject: ['missing'] }),
  ], { a: () => ({}), b: () => ({}) }, { seed: { platform: {} } })
  await b.loader.import('a', '', {})
  await b.loader.import('b', '', {})
  expect(b.fetched).toEqual([APPLICATION_URL])
})


it('rejects a wire request with no dynamic row or platform supplier at materialization', async () => {
  const b = bench([row('a', { external: ['missing'] })], { a: loadModule => ({ value: loadModule('missing') }) })
  await expect(b.loader.import('a', '', {})).rejects.toThrow('missed the module table')
})

it.each([0, 1])('cancels only waiter %s while the other prefetch shares its bundle', async (cancelIndex) => {
  const b = bench([row('a')], { a: () => ({ version: 1 }) }, { gated: [APPLICATION_URL] })
  const first = new AbortController()
  const second = new AbortController()
  const loads = [b.loader.prefetch('a', first.signal), b.loader.prefetch('a', second.signal)]
  const failed = expect(loads[cancelIndex]).rejects.toThrow('withdrawn')
  ;[first, second][cancelIndex]!.abort(new Error('withdrawn'))
  try { await failed }
  finally { b.gates.get(APPLICATION_URL)?.() }
  await loads[1 - cancelIndex]
  expect(b.fetched).toEqual([APPLICATION_URL])
  await expect(b.loader.import('a', '', {})).resolves.toEqual({ version: 1 })
})

it('claims the style inventory of its exact graph owner', async () => {
  const id = 'a\nb'
  const b = bench([row(id)], { [id]: () => {
    const owned = document.createElement('style')
    owned.setAttribute('data-plugin', id)
    owned.setAttribute('data-plugin-css', 'entry.css')
    const other = document.createElement('style')
    other.setAttribute('data-plugin', 'anb')
    document.head.append(owned, other)
    return {}
  } })
  await b.loader.import(id, '', {})
  expect(b.loader.loadCache.get(id)?.styles).toEqual(['entry.css'])
})
