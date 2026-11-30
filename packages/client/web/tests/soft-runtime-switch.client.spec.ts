// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createClientModuleSystem, apply as modulesApply } from '@deepseek-ai/dsh-client-modules/client'
import type { ClientModuleLoaderTarget, DshWindow, WebBootGraph } from '@deepseek-ai/dsh-client-modules/client'
import { moduleBootstrapScript } from '../../modules/src/module-bootstrap.ts'
import { AppWebEntry, type SoftRuntimeSwitch } from '../src/boot.ts'

const RUNTIME_A = '10000000-0000-4000-8000-000000000001'
const RUNTIME_B = '10000000-0000-4000-8000-000000000002'
const NODE_A = '20000000-0000-4000-8000-000000000001'
const NODE_B = '20000000-0000-4000-8000-000000000002'

function makeGraph(release: { version: string; commit: string }, rev = 'rev-1'): WebBootGraph {
  return {
    rev: `${release.version}-${release.commit}-${rev}`,
    release,
    entries: [
      { id: '@deepseek-ai/dsh-client-modules', url: 'plugins/combo.js??@deepseek-ai/dsh-client-modules/client.js&rev=boot-1', rev: 'boot-1' },
      { id: '@deepseek-ai/dsh-client-ui-renderer', url: `plugins/combo.js??@deepseek-ai/dsh-client-ui-renderer/client.js&rev=${rev}`, rev },
    ],
    batches: [
      { phase: 'bootstrap', url: 'plugins/combo.js??@deepseek-ai/dsh-client-modules/client.js&rev=boot-1', rev: 'boot-1', entries: ['@deepseek-ai/dsh-client-modules'] },
      { phase: 'application', url: `plugins/combo.js??@deepseek-ai/dsh-client-ui-renderer/client.js&rev=${rev}`, rev, entries: ['@deepseek-ai/dsh-client-ui-renderer'] },
    ],
  }
}

function identityFor(principalId: number, runtimeId: string, nodeId: string, scope: 'personal' | { projectId: number }) {
  return {
    version: 1,
    principalId,
    runtimeTarget: scope === 'personal'
      ? { kind: 'personal', runtimeId, nodeId }
      : { kind: 'project', projectId: scope.projectId, runtimeId, nodeId },
  }
}

const originalFetch = globalThis.fetch
const originalUrl = location.href

afterEach(() => {
  globalThis.fetch = originalFetch
  document.body.innerHTML = ''
  const globals = globalThis as Record<string, unknown>
  delete globals.__DSH_BOOT__
  delete globals.__DSH_DOCUMENT_IDENTITY__
  delete globals.__DSH_WORKBENCH_CONFIG__
  delete globals.__ModuleLoader__
  history.replaceState(null, '', originalUrl)
})

describe('AppWebEntry in-process SPA runtime switch', () => {
  function setupBoot(release = { version: '0.2.1', commit: 'abc1234' }, blocked: () => boolean = () => false) {
    const win = globalThis as DshWindow & Record<string, unknown>
    const mountedRuntimes: string[] = []
    const disposedRuntimes: string[] = []
    let rendererBundleLoads = 0
    let switchRuntime: SoftRuntimeSwitch | undefined

    const facade: ClientModuleLoaderTarget = {
      mode: 'queue',
      pendingQueue: [],
      load(registration) { this.pendingQueue.push(registration) },
      create(options) {
        return createClientModuleSystem(
          this,
          { id: '@deepseek-ai/dsh-client-modules', exports: { apply: modulesApply, createClientModuleSystem } },
          options,
        )
      },
    }
    win.__ModuleLoader__ = facade
    win.__DSH_BOOT__ = makeGraph(release)
    win.__DSH_DOCUMENT_IDENTITY__ = identityFor(7, RUNTIME_A, NODE_A, 'personal')
    win.__DSH_WORKBENCH_CONFIG__ = { extra: 'from-a' }
    history.replaceState(null, '', `/?dshRuntime=${RUNTIME_A}`)

    const sources = document.createElement('script')
    sources.type = 'application/json'
    sources.id = 'dsh-runtime-switch-sources'
    sources.textContent = JSON.stringify({ globals: ['__DSH_DOCUMENT_IDENTITY__', '__DSH_BOOT__'], scripts: [] })
    document.body.append(sources)
    const container = document.createElement('div')
    document.body.append(container)

    const loadBundle = async (url: string): Promise<void> => {
      if (url.includes('@deepseek-ai/dsh-client-ui-renderer')) {
        rendererBundleLoads += 1
        facade.load({
          id: '@deepseek-ai/dsh-client-ui-renderer',
          factory: () => ({
            apply(ctx: Context) {
              ctx.on('web/runtime-switch-blocked', () => blocked() ? true : undefined)
              switchRuntime = ctx.get('switchWebRuntime')
              const currentIdentity = (globalThis as {
                __DSH_DOCUMENT_IDENTITY__?: { runtimeTarget: { runtimeId: string } }
              }).__DSH_DOCUMENT_IDENTITY__
              const runtimeId = currentIdentity?.runtimeTarget.runtimeId ?? 'unknown'
              ctx.provide('uiRenderer' as never, {
                mount(el: HTMLElement) {
                  mountedRuntimes.push(runtimeId)
                  el.textContent = `runtime:${runtimeId}`
                  return () => {
                    disposedRuntimes.push(runtimeId)
                    el.textContent = ''
                  }
                },
              } as never)
            },
          }),
        })
      }
    }

    const entry = new AppWebEntry(container, { loadBundle })
    return {
      entry,
      container,
      mountedRuntimes,
      disposedRuntimes,
      getRendererBundleLoads: () => rendererBundleLoads,
      documentSwitch: () => switchRuntime,
    }
  }

  it('switches to a same-release runtime in-process with zero bundle re-fetch, updates URL, and supports popstate back', async () => {
    const release = { version: '0.2.1', commit: 'abc1234' }
    const { entry, container, mountedRuntimes, disposedRuntimes, getRendererBundleLoads, documentSwitch } = setupBoot(release)
    await entry.run()

    expect(container.textContent).toBe(`runtime:${RUNTIME_A}`)
    expect(getRendererBundleLoads()).toBe(1)

    const hook = documentSwitch()
    expect(hook).toBeTypeOf('function')

    globalThis.fetch = vi.fn(async (input) => {
      const url = new URL(String(input), location.origin)
      const runtimeId = url.searchParams.get('dshRuntime')!
      const isB = runtimeId === RUNTIME_B
      const identity = isB
        ? identityFor(7, RUNTIME_B, NODE_B, { projectId: 42 })
        : identityFor(7, RUNTIME_A, NODE_A, 'personal')
      return new Response(JSON.stringify({
        version: 1,
        kind: 'injections',
        rows: [
          { kind: 'global', name: '__DSH_DOCUMENT_IDENTITY__', value: identity },
          { kind: 'global', name: '__DSH_BOOT__', value: makeGraph(release) },
        ],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-dsh-principal-id': '7' },
      })
    }) as typeof fetch

    const switched = await hook!({
      destination: `/?dshRuntime=${RUNTIME_B}`,
      runtimeId: RUNTIME_B,
      scope: 'project:42',
      nodeId: NODE_B,
    })

    expect(switched).toBe(true)
    expect(location.search).toBe(`?dshRuntime=${RUNTIME_B}`)
    expect(container.textContent).toBe(`runtime:${RUNTIME_B}`)
    // Old Cordis context was cleanly disposed, stale global removed, and renderer bundle was NOT re-downloaded!
    expect(disposedRuntimes).toEqual([RUNTIME_A])
    expect(mountedRuntimes).toEqual([RUNTIME_A, RUNTIME_B])
    expect(getRendererBundleLoads()).toBe(1)
    expect((globalThis as Record<string, unknown>).__DSH_WORKBENCH_CONFIG__).toBeUndefined()

    // Popstate transition back to Runtime A also switches in-process with zero bundle fetch.
    history.replaceState({ dshSoftNav: true, runtimeId: RUNTIME_A, scope: 'personal', nodeId: NODE_A }, '', `/?dshRuntime=${RUNTIME_A}`)
    window.dispatchEvent(new PopStateEvent('popstate', {
      state: { dshSoftNav: true, runtimeId: RUNTIME_A, scope: 'personal', nodeId: NODE_A },
    }))
    await vi.waitFor(() => {
      expect(container.textContent).toBe(`runtime:${RUNTIME_A}`)
    })
    expect(disposedRuntimes).toEqual([RUNTIME_A, RUNTIME_B])
    expect(getRendererBundleLoads()).toBe(1)

    await entry.dispose()
    expect(await hook!({ destination: '/', runtimeId: RUNTIME_A, scope: 'personal' })).toBe(false)
  })

  it('keeps the current document and browser history when a draft blocks Back', async () => {
    const release = { version: '1', commit: 'same' }
    let blocked = false
    const f = setupBoot(release, () => blocked)
    await f.entry.run()
    const request = vi.fn(async () => Response.json({ version: 1, kind: 'injections', rows: [
      { kind: 'global', name: '__DSH_BOOT__', value: makeGraph(release) },
      { kind: 'global', name: '__DSH_DOCUMENT_IDENTITY__', value: identityFor(7, RUNTIME_B, NODE_B, 'personal') },
      { kind: 'script', placement: 'head', role: 'module-bootstrap', text: moduleBootstrapScript },
    ] }, { headers: { 'x-dsh-principal-id': '7' } }))
    globalThis.fetch = request
    try {
      expect(await f.documentSwitch()!({ destination: '/?dshRuntime=' + RUNTIME_B, runtimeId: RUNTIME_B, nodeId: NODE_B, scope: 'personal' })).toBe(true)
      blocked = true
      const forward = vi.spyOn(history, 'go')
      history.back()
      await vi.waitFor(() => { expect(forward).toHaveBeenCalledWith(1) })
      await vi.waitFor(() => { expect(location.search).toContain(RUNTIME_B) })
      expect(f.mountedRuntimes).toEqual([RUNTIME_A, RUNTIME_B])
      expect(request).toHaveBeenCalledOnce()
    } finally { vi.restoreAllMocks(); await f.entry.dispose() }
  })

  it('refuses native sources with unknown globals before requesting another Runtime', async () => {
    const release = { version: '1', commit: 'same' }
    const f = setupBoot(release)
    document.getElementById('dsh-runtime-switch-sources')!.textContent = JSON.stringify({ globals: ['customRuntimeState'], scripts: [] })
    await f.entry.run()
    const target = { destination: '/?dshRuntime=' + RUNTIME_B, runtimeId: RUNTIME_B, nodeId: NODE_B, scope: 'personal' as const }
    const request = vi.fn()
    globalThis.fetch = request
    try {
      expect(await f.documentSwitch()!(target)).toBe(false)
      expect(request).not.toHaveBeenCalled()
      expect(f.disposedRuntimes).toEqual([])
    } finally { await f.entry.dispose() }
  })

  it.each([undefined, 'module-bootstrap'])('requires a native navigation for a custom inline script with role %s', async (role) => {
    const release = { version: '1', commit: 'same' }
    const f = setupBoot(release)
    await f.entry.run()
    const text = 'window.__ModuleLoader__=window.__ModuleLoader__;void 0'
    const inline = document.createElement('script')
    inline.textContent = text
    document.head.append(inline)
    globalThis.fetch = vi.fn(async () => Response.json({ version: 1, kind: 'injections', rows: [
      { kind: 'global', name: '__DSH_BOOT__', value: makeGraph(release) },
      { kind: 'global', name: '__DSH_DOCUMENT_IDENTITY__', value: identityFor(7, RUNTIME_B, NODE_B, 'personal') },
      { kind: 'script', placement: 'head', text, role },
    ] }, { headers: { 'x-dsh-principal-id': '7' } }))
    try {
      expect(await f.documentSwitch()!({ destination: '/?dshRuntime=' + RUNTIME_B, runtimeId: RUNTIME_B, scope: 'personal' })).toBe(false)
      expect(f.disposedRuntimes).toEqual([])
    } finally { inline.remove(); await f.entry.dispose() }
  })

  it('cancels an obsolete target probe and rechecks draft ownership after a pending response', async () => {
    const release = { version: '1', commit: 'same' }
    let blocked = false
    const f = setupBoot(release, () => blocked)
    await f.entry.run()
    const target = { destination: '/?dshRuntime=' + RUNTIME_B, runtimeId: RUNTIME_B, nodeId: NODE_B, scope: 'personal' as const }
    const started: PromiseWithResolvers<void> = Promise.withResolvers()
    const second: PromiseWithResolvers<void> = Promise.withResolvers()
    const reply = Promise.withResolvers<Response>()
    globalThis.fetch = vi.fn().mockImplementationOnce((_url, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => { reject(new Error('superseded')) }, { once: true })
      started.resolve()
    })).mockImplementationOnce(() => { second.resolve(); return reply.promise })
    try {
      const first = f.documentSwitch()!(target)
      await started.promise
      const next = f.documentSwitch()!(target)
      await second.promise
      blocked = true
      reply.resolve(Response.json({ version: 1, kind: 'full-index' }, { headers: { 'x-dsh-principal-id': '7' } }))
      expect(await first).toBe(false)
      expect(await next).toBe(true)
      expect(f.disposedRuntimes).toEqual([])
      expect(location.search).toContain(RUNTIME_A)
    } finally { reply.resolve(new Response()); await f.entry.dispose() }
  })

  it('returns false without tearing down the live context on release mismatch, full-index, or account change', async () => {
    const release = { version: '0.2.1', commit: 'abc1234' }
    const { entry, container, disposedRuntimes } = setupBoot(release)
    await entry.run()

    // 1. Release mismatch -> returns false and keeps Runtime A mounted.
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      version: 1,
      kind: 'injections',
      rows: [
        { kind: 'global', name: '__DSH_DOCUMENT_IDENTITY__', value: identityFor(7, RUNTIME_B, NODE_B, 'personal') },
        { kind: 'global', name: '__DSH_BOOT__', value: makeGraph({ version: '0.2.2', commit: 'newer99' }) },
      ],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-dsh-principal-id': '7' },
    }))
    expect(await entry.switchRuntime({ destination: `/?dshRuntime=${RUNTIME_B}`, runtimeId: RUNTIME_B, scope: 'personal' })).toBe(false)
    expect(container.textContent).toBe(`runtime:${RUNTIME_A}`)
    expect(disposedRuntimes).toEqual([])

    // 2. Host requires full-index -> returns false.
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ version: 1, kind: 'full-index' }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-dsh-principal-id': '7' },
    }))
    expect(await entry.switchRuntime({ destination: `/?dshRuntime=${RUNTIME_B}`, runtimeId: RUNTIME_B, scope: 'personal' })).toBe(false)
    expect(container.textContent).toBe(`runtime:${RUNTIME_A}`)

    // 3. Principal changed -> returns false without adopting foreign identity.
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      version: 1,
      kind: 'injections',
      rows: [
        { kind: 'global', name: '__DSH_DOCUMENT_IDENTITY__', value: identityFor(9, RUNTIME_B, NODE_B, 'personal') },
        { kind: 'global', name: '__DSH_BOOT__', value: makeGraph(release) },
      ],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-dsh-principal-id': '9' },
    }))
    expect(await entry.switchRuntime({ destination: `/?dshRuntime=${RUNTIME_B}`, runtimeId: RUNTIME_B, scope: 'personal' })).toBe(false)
    expect(container.textContent).toBe(`runtime:${RUNTIME_A}`)
    expect(disposedRuntimes).toEqual([])

    await entry.dispose()
  })

  it('allows in-process switching when target index rows include default theme-bootstrap rows and rejects untagged styles or head theme scripts', async () => {
    const release = { version: '0.2.1', commit: 'abc1234' }
    const f = setupBoot(release)
    await f.entry.run()
    try {
      globalThis.fetch = vi.fn(async () => Response.json({
        version: 1,
        kind: 'injections',
        rows: [
          { kind: 'global', name: '__DSH_BOOT__', value: makeGraph(release) },
          { kind: 'global', name: '__DSH_DOCUMENT_IDENTITY__', value: identityFor(7, RUNTIME_B, NODE_B, 'personal') },
          { kind: 'script', placement: 'head', role: 'module-bootstrap', text: moduleBootstrapScript },
          { kind: 'style', role: 'theme-bootstrap', text: ':root{color-scheme:dark}' },
          { kind: 'script', placement: 'body', role: 'theme-bootstrap', text: 'document.documentElement.dataset.dsThemeSource="dark"' },
        ],
      }, { headers: { 'x-dsh-principal-id': '7' } }))
      expect(await f.documentSwitch()!({ destination: `/?dshRuntime=${RUNTIME_B}`, runtimeId: RUNTIME_B, nodeId: NODE_B, scope: 'personal' })).toBe(true)
      expect(f.mountedRuntimes).toEqual([RUNTIME_A, RUNTIME_B])

      globalThis.fetch = vi.fn(async () => Response.json({
        version: 1,
        kind: 'injections',
        rows: [
          { kind: 'global', name: '__DSH_BOOT__', value: makeGraph(release) },
          { kind: 'global', name: '__DSH_DOCUMENT_IDENTITY__', value: identityFor(7, RUNTIME_A, NODE_A, 'personal') },
          { kind: 'script', placement: 'head', role: 'theme-bootstrap', text: 'void 0' },
        ],
      }, { headers: { 'x-dsh-principal-id': '7' } }))
      expect(await f.documentSwitch()!({ destination: `/?dshRuntime=${RUNTIME_A}`, runtimeId: RUNTIME_A, nodeId: NODE_A, scope: 'personal' })).toBe(false)
    } finally { await f.entry.dispose() }
  })
})
