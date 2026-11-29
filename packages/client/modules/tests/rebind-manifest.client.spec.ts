// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { ClientModuleSystem } from '../src/client/system.ts'
import { parseBootManifest, type ClientModuleLoaderTarget, type WebBootGraph } from '../src/client/manifest.ts'

function createFacade(): ClientModuleLoaderTarget {
  return {
    mode: 'queue',
    pendingQueue: [],
    load(registration) { this.pendingQueue.push(registration) },
    create() { throw new Error('unused') },
  }
}

function makeGraph(
  release: { version: string; commit?: string },
  entries: { id: string; rev: string }[],
): WebBootGraph {
  return {
    rev: entries.map(e => `${e.id}@${e.rev}`).join(','),
    release,
    entries: entries.map(({ id, rev }) => ({
      id,
      rev,
      url: `plugins/combo.js??${id}/client.js&rev=${rev}`,
    })),
    batches: entries.map(({ id, rev }) => ({
      phase: id === '@deepseek-ai/dsh-client-modules' ? 'bootstrap' : 'application',
      url: `plugins/combo.js??${id}/client.js&rev=${rev}`,
      rev,
      entries: [id],
    })),
  }
}

afterEach(() => {
  document.head.querySelectorAll('style[data-plugin]').forEach((el) => { el.remove() })
})

describe('ClientModuleSystem soft-navigation rebinding', () => {
  it('accepts same-release graphs and rejects mismatched release, changed bootstrap rev, or malformed graphs', () => {
    const facade = createFacade()
    const initial = makeGraph({ version: '0.2.1', commit: 'abc123' }, [
      { id: '@deepseek-ai/dsh-client-modules', rev: 'boot-1' },
      { id: '@fixture/alpha', rev: 'rev-a' },
    ])
    const system = new ClientModuleSystem({
      manifest: parseBootManifest(initial),
      staticModules: {},
      registrationTarget: facade,
      bootstrapModule: { id: '@deepseek-ai/dsh-client-modules', exports: { apply() {} } },
      loadBundle: async () => {},
    })

    // Same release + same bootstrap rev -> accepted.
    const compatible = makeGraph({ version: '0.2.1', commit: 'abc123' }, [
      { id: '@deepseek-ai/dsh-client-modules', rev: 'boot-1' },
      { id: '@fixture/alpha', rev: 'rev-a' },
      { id: '@fixture/beta', rev: 'rev-b' },
    ])
    expect(system.canRebindManifest(compatible)).toBeDefined()

    // Different release version or commit -> rejected.
    expect(system.canRebindManifest(makeGraph({ version: '0.2.2', commit: 'abc123' }, [
      { id: '@deepseek-ai/dsh-client-modules', rev: 'boot-1' },
    ]))).toBeUndefined()
    expect(system.canRebindManifest(makeGraph({ version: '0.2.1', commit: 'def456' }, [
      { id: '@deepseek-ai/dsh-client-modules', rev: 'boot-1' },
    ]))).toBeUndefined()

    // Bootstrap module rev changed or removed -> rejected.
    expect(system.canRebindManifest(makeGraph({ version: '0.2.1', commit: 'abc123' }, [
      { id: '@deepseek-ai/dsh-client-modules', rev: 'boot-2' },
    ]))).toBeUndefined()
    expect(system.canRebindManifest(makeGraph({ version: '0.2.1', commit: 'abc123' }, [
      { id: '@fixture/alpha', rev: 'rev-a' },
    ]))).toBeUndefined()

    // Malformed graph -> rejected.
    expect(system.canRebindManifest({ release: { version: '0.2.1', commit: 'abc123' } })).toBeUndefined()
  })

  it('reuses warm factories/exports/styles across rebind while invalidating changed entries and pruning removed ones', async () => {
    const facade = createFacade()
    const fetched: string[] = []
    let alphaVersion = 1
    let alphaMounts = 0
    const loadBundle = vi.fn(async (url: string) => {
      fetched.push(url)
      if (url.includes('@fixture/alpha') && url.includes('rev-a1')) {
        facade.load({
          id: '@fixture/alpha',
          factory: () => {
            const style = document.createElement('style')
            style.dataset.plugin = '@fixture/alpha'
            style.dataset.pluginCss = '@fixture/alpha/a.css'
            document.head.append(style)
            return { apply() { alphaMounts += 1 } }
          },
        })
      } else if (url.includes('@fixture/removed')) {
        facade.load({
          id: '@fixture/removed',
          factory: () => {
            const style = document.createElement('style')
            style.dataset.plugin = '@fixture/removed'
            style.dataset.pluginCss = '@fixture/removed/r.css'
            document.head.append(style)
            return { apply() {} }
          },
        })
      } else if (url.includes('@fixture/updated') && url.includes('rev-u1')) {
        facade.load({ id: '@fixture/updated', factory: () => ({ apply() {}, version: 1 }) })
      } else if (url.includes('@fixture/updated') && url.includes('rev-u2')) {
        facade.load({ id: '@fixture/updated', factory: () => ({ apply() { alphaVersion = 2 }, version: 2 }) })
      }
    })

    const initial = makeGraph({ version: '0.2.1', commit: 'same' }, [
      { id: '@deepseek-ai/dsh-client-modules', rev: 'boot-1' },
      { id: '@fixture/alpha', rev: 'rev-a1' },
      { id: '@fixture/removed', rev: 'rev-r1' },
      { id: '@fixture/updated', rev: 'rev-u1' },
    ])
    const system = new ClientModuleSystem({
      manifest: parseBootManifest(initial),
      staticModules: {},
      registrationTarget: facade,
      bootstrapModule: { id: '@deepseek-ai/dsh-client-modules', exports: { apply() {} } },
      loadBundle,
    })

    const ctx1 = new Context()
    await ctx1.plugin(Loader)
    ctx1.loader.internal = system as never
    await system.entries.start(ctx1.loader, system.manifest)
    expect(alphaMounts).toBe(1)
    expect(document.head.querySelector('style[data-plugin="@fixture/alpha"]')).not.toBeNull()
    expect(document.head.querySelector('style[data-plugin="@fixture/removed"]')).not.toBeNull()
    await ctx1.fiber.dispose()

    const nextGraph = makeGraph({ version: '0.2.1', commit: 'same' }, [
      { id: '@deepseek-ai/dsh-client-modules', rev: 'boot-1' },
      { id: '@fixture/alpha', rev: 'rev-a1' },
      { id: '@fixture/updated', rev: 'rev-u2' },
    ])
    const nextManifest = system.canRebindManifest(nextGraph)
    expect(nextManifest).toBeDefined()
    fetched.length = 0
    system.rebindManifest(nextManifest!)

    // Removed plugin's style was cleaned up; matching-rev alpha kept its style and cache.
    expect(document.head.querySelector('style[data-plugin="@fixture/removed"]')).toBeNull()
    expect(document.head.querySelector('style[data-plugin="@fixture/alpha"]')).not.toBeNull()
    expect(system.loadCache.has('@fixture/alpha')).toBe(true)
    expect(system.loadCache.has('@fixture/updated')).toBe(false)

    // Booting a fresh Cordis Context re-runs alpha.apply() with ZERO network fetch for alpha,
    // and fetches ONLY the changed @fixture/updated bundle!
    const ctx2 = new Context()
    await ctx2.plugin(Loader)
    ctx2.loader.internal = system as never
    await system.entries.start(ctx2.loader, system.manifest)
    expect(alphaMounts).toBe(2)
    expect(alphaVersion).toBe(2)
    expect(fetched.some(url => url.includes('@fixture/alpha'))).toBe(false)
    expect(fetched.some(url => url.includes('@fixture/updated') && url.includes('rev-u2'))).toBe(true)
    await ctx2.fiber.dispose()
  })

  it('rematerializes cached transitive consumers and uses individual files when a batch contains a warm factory', async () => {
    const facade = createFacade()
    const release = { version: '1', commit: 'same' }
    const bootId = '@deepseek-ai/dsh-client-modules'
    const graph = (rev: string): WebBootGraph => {
      const value = makeGraph(release, [{ id: bootId, rev: 'boot' }, { id: 'parent', rev: 'p' },
        { id: 'middle', rev: 'm' }, { id: 'leaf', rev }, { id: 'extra', rev: 'extra' }])
      value.entries[1]!.external = ['middle']
      value.entries[2]!.external = ['leaf']
      if (rev === 'next') value.batches = [value.batches[0]!, { phase: 'application', url: 'mixed', rev: 'all',
        entries: ['parent', 'middle', 'leaf', 'extra'] }]
      return value
    }
    const fetched: string[] = []
    const system = new ClientModuleSystem({ registrationTarget: facade, manifest: parseBootManifest(graph('first')), staticModules: {},
      bootstrapModule: { id: bootId, exports: {} }, loadBundle: async (url) => {
        fetched.push(url)
        if (url === 'mixed') throw new Error('A batch containing a registered factory cannot execute again')
        const id = ['parent', 'middle', 'leaf', 'extra'].find(name => url.includes(name))
        if (id === undefined) throw new Error('Unexpected module URL')
        facade.load({ id, factory: (require) => {
          const dependency = id === 'parent' ? 'middle' : id === 'middle' ? 'leaf' : undefined
          return dependency === undefined ? { generation: url } : require(dependency) as { generation: string }
        } })
      },
    })
    expect(await system.import('parent')).toEqual({ generation: 'plugins/combo.js??leaf/client.js&rev=first' })
    const next = system.canRebindManifest(graph('next'))
    if (next === undefined) throw new Error('Expected a compatible graph')
    system.rebindManifest(next)
    fetched.length = 0
    expect(await system.import('parent')).toEqual({ generation: 'plugins/combo.js??leaf/client.js&rev=next' })
    expect(await system.import('extra')).toEqual({ generation: 'plugins/combo.js??extra/client.js&rev=extra' })
    expect(fetched).toEqual([expect.stringContaining('leaf/client.js'), expect.stringContaining('extra/client.js')])
  })
})
