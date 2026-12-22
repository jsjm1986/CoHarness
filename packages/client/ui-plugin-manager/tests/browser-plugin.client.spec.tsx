// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, ProjectUiPolicyRuntime, SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import type { ILayout, PanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { stubDeveloperTools, stubMutationScope, TestRemote, usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import type { SettingsMirrorSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ClientEntryState } from '@deepseek-ai/dsh-client-modules/client'
import type { PluginManagementCatalog } from '@deepseek-ai/dsh-api-remotes/client'
import type { ClientSessionContext, InputTriggerServiceContract } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { createNavigationStore } from '../src/client/navigation-store.ts'
import { apply, inject, NS, PANEL_ID } from '../src/client/index.ts'
import { PluginManagerTitle } from '../src/client/PluginManagerTitle.tsx'
import { PluginRefreshToast, type PluginRefreshToastFace } from '../src/client/PluginRefreshToast.tsx'
import { PluginsPanelIcon } from '../src/client/PluginsPanelIcon.tsx'
import type { PluginManagerFace } from '../src/client/manager-store.ts'

usePinnedBrowserLanguages('zh-CN')
afterEach(cleanup)

async function bench() {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SlotRegistry).await()
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  type CatalogResult = { ok: true; value: PluginManagementCatalog } | { ok: false; error: Error }
  const list = vi.fn<(_include: boolean, signal: AbortSignal) => Promise<CatalogResult>>(() => Promise.resolve({
    ok: true as const, value: { managementAvailable: true, manage: true, bundles: [], plugins: [] },
  }))
  const remote = new TestRemote(ctx)
  const pluginInventory = { list: vi.fn(async () => ({ ok: true as const, value: { entries: [] } })) }
  const pluginRegistryProbe = { fastest: vi.fn(async () => ({ ok: true as const, value: null })) }
  const pluginManager = {
    catalog: list,
    listBundles: vi.fn(() => Promise.resolve({ ok: true as const, value: [] })),
    listPlugins: vi.fn(() => Promise.resolve({ ok: true as const, value: [] })),
    registries: vi.fn(() => Promise.resolve({ ok: true as const, value: { registry: null, fallbackRegistries: [], resolved: null } })),
    access: vi.fn(() => Promise.resolve({ ok: true as const, value: { manage: true } })),
  }
  ctx.provide('remote.pluginInventory', pluginInventory)
  ctx.provide('remote.pluginRegistryProbe', pluginRegistryProbe)
  ctx.provide('remote.pluginManager', pluginManager)
  Object.assign(remote, { pluginInventory, pluginRegistryProbe, pluginManager })
  const describeStore = createSnapshotStore<SettingsMirrorSnapshot>({
    status: 'ready', error: null,
    view: { writable: true, hasDocument: true, namespaces: [] },
  })
  ctx.provide('settingsScope', {
    describe: () => ({
      getSnapshot: () => describeStore.getSnapshot(),
      subscribe: (listener: () => void) => describeStore.subscribe(listener),
      ensure: () => Promise.resolve(),
      acceptView: () => {},
    }),
    bind: () => stubMutationScope().scope,
    developerTools: stubDeveloperTools().preference,
  } as never)
  const panelInfo = createSnapshotStore<PanelInfo>({ activePanelId: null })
  const selectPanel = vi.fn<ILayout['selectPanel']>((activePanelId) => { panelInfo.set({ activePanelId }) })
  ctx.provide('layout', { panelInfo, selectPanel, beginNavigation: () => new AbortController().signal,
    toggleSidebar: vi.fn(), openRightbar: vi.fn(), closeRightbar: vi.fn() })
  const clientSync = createSnapshotStore<ClientEntryState>({ syncing: false, failures: [] })
  const retryClient = vi.fn(() => Promise.resolve())
  ctx.provide('modules', { entries: { state: clientSync, retry: retryClient } } as never)
  const scopePolicy = new ProjectUiPolicyRuntime()
  ctx.provide('projectUiPolicy', scopePolicy)
  return { ctx, slots: ctx.get('slots') as SlotRegistry, locale, list, remote, selectPanel, panelInfo, clientSync, retryClient, scopePolicy }
}

function declare(slots: SlotRegistry): () => void {
  return slots.register({
    name: 'root',
    children: {
      'main': { kind: 'keyed', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
      'shell.mobile.header.title': { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
    },
  } as never, () => null)
}

describe('ui-plugin-manager browser plugin', () => {
  it('limits localized plugin mentions to the current authorized inventory and retires the source on unload', async () => {
    const b = await bench()
    const release = vi.fn()
    const registerSource = vi.fn<InputTriggerServiceContract['registerSource']>(() => release)
    b.ctx.provide('inputTriggers', { registerSource })
    const fiber = b.ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    await vi.waitFor(() => { expect(registerSource).toHaveBeenCalledOnce() })
    const source = registerSource.mock.calls[0]![0]
    const session: ClientSessionContext = { sessionId: 'target' as ClientSessionContext['sessionId'] }
    const signal = new AbortController().signal
    const read = () => source.candidates(session, { query: '', position: 'inline', drilled: false, signal })
    const catalog: PluginManagementCatalog = {
      managementAvailable: true, manage: true, plugins: [],
      bundles: [{
        name: '@team/example', installed: true, optional: false, removable: true, enabled: true,
        rows: [], overrides: [], meta: { title: { en: 'Example', zh: '示例' } },
      }],
    }
    b.list.mockResolvedValueOnce({ ok: true, value: catalog })
    expect(await read()).toMatchObject([{ label: '示例', value: '@[示例](dsh-plugin:@team/example)' }])
    expect(b.list).toHaveBeenCalledWith(false, signal)
    b.list.mockResolvedValueOnce({ ok: true, value: { ...catalog, managementAvailable: false } })
    expect(await read()).toEqual([])
    b.list.mockResolvedValueOnce({ ok: false, error: new Error('denied') })
    expect(await read()).toEqual([])
    await fiber.dispose()
    expect(release).toHaveBeenCalledOnce()
  })

  it('resets bundle selection when leaving Plugins and releases its panel observer with the registration', async () => {
    const b = await bench()
    const removeRoot = declare(b.slots)
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const entry = b.slots.entries('main')[0]!
    assert(entry.store && 'create' in entry.store)
    const navigation = (entry.store as ReturnType<typeof createNavigationStore>).create()
    b.ctx.pluginNavigation.openBundle('dsh-navigation-test')
    expect(b.panelInfo.getSnapshot().activePanelId).toBe(PANEL_ID)
    expect(navigation.getSnapshot()).toEqual({ tab: 'installed', view: { kind: 'package', name: 'dsh-navigation-test' } })
    b.selectPanel(null)
    expect(navigation.getSnapshot()).toEqual({ tab: 'installed', view: { kind: 'list' } })
    b.selectPanel(PANEL_ID)
    expect(navigation.getSnapshot()).toEqual({ tab: 'installed', view: { kind: 'list' } })
    navigation.actions.setTab('discover')
    b.ctx.pluginNavigation.openItem('speech-to-text')
    expect(b.panelInfo.getSnapshot().activePanelId).toBe(PANEL_ID)
    expect(navigation.getSnapshot()).toEqual({ tab: 'installed', view: { kind: 'item', id: 'speech-to-text' } })
    b.ctx.pluginNavigation.openList()
    expect(b.panelInfo.getSnapshot().activePanelId).toBe(PANEL_ID)
    expect(navigation.getSnapshot()).toEqual({ tab: 'installed', view: { kind: 'list' } })
    b.ctx.pluginNavigation.openItem('speech-to-text')
    removeRoot()
    b.selectPanel(null)
    expect(navigation.getSnapshot()).toEqual({ tab: 'installed', view: { kind: 'item', id: 'speech-to-text' } })
  })

  it('shares refresh failures with the overlay after navigation and releases both registrations across reloads', async () => {
    const b = await bench()
    const fiber = b.ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    expect(b.slots.entries('shell.overlay')).toHaveLength(0)
    const removeRoot = declare(b.slots)
    // The navigation service arrives with the panel registration and answers
    // before the panel ever renders.
    await vi.waitFor(() => { expect(b.ctx.get('pluginNavigation')).toBeDefined() })
    b.ctx.pluginNavigation.openItem('speech-to-text')
    expect(b.selectPanel).toHaveBeenCalledWith(PANEL_ID)
    const mainInjected: object = b.slots.entries('main')[0]!.inject!()
    const face = mainInjected as PluginManagerFace
    const overlayInjected: object = b.slots.entries('shell.overlay')[0]!.inject!()
    const overlay = overlayInjected as PluginRefreshToastFace
    expect(overlay.hooks.pluginManager).toBe(face.hooks.pluginManager)
    face.ensure()
    await vi.waitFor(() => { expect(face.hooks.pluginManager.getSnapshot().status).toBe('ready') })
    b.selectPanel(PANEL_ID)
    b.list.mockRejectedValueOnce(new Error('offline'))
    face.refresh()
    b.selectPanel(null)
    await vi.waitFor(() => { expect(overlay.hooks.pluginManager.getSnapshot().notice?.kind).toBe('refresh-failed') })
    overlay.dismissNotice()
    expect(face.hooks.pluginManager.getSnapshot().notice).toBeNull()
    removeRoot()
    expect(b.slots.entries('shell.overlay')).toHaveLength(0)
    expect(b.slots.entries('main')).toHaveLength(0)
    declare(b.slots)
    const remountedInjected: object = b.slots.entries('shell.overlay')[0]!.inject!()
    expect((remountedInjected as PluginRefreshToastFace).hooks.pluginManager).toBe(face.hooks.pluginManager)
    await fiber.dispose()
    expect(b.slots.entries('shell.overlay')).toHaveLength(0)
    expect(b.slots.entries('main')).toHaveLength(0)
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const reloadedInjected: object = b.slots.entries('shell.overlay')[0]!.inject!()
    expect((reloadedInjected as PluginRefreshToastFace).hooks.pluginManager).not.toBe(face.hooks.pluginManager)
    expect((reloadedInjected as PluginRefreshToastFace).hooks.pluginManager.getSnapshot().notice).toBeNull()
  })

  it('declares only the services the page and its Remote methods use', () => {
    expect(inject).toEqual(['slots', 'locale', 'remote', 'remote.pluginManager', 'remote.pluginRegistryProbe', 'settingsScope', 'layout', 'modules', 'projectUiPolicy'])
  })

  it('registers the sidebar entry and its page, which reads the Host only once rendered and follows Host changes', async () => {
    const b = await bench()
    declare(b.slots)
    const fiber = b.ctx.plugin({ inject: [...inject], apply })
    await fiber.await()

    b.ctx.pluginNavigation.openBundle('dsh-navigation-test')
    expect(b.selectPanel).toHaveBeenCalledWith(PANEL_ID)
    const entry = b.slots.entries('main')[0]!
    assert(entry.store && 'create' in entry.store)
    expect(entry.store.create().getSnapshot()).toEqual({ tab: 'installed', view: { kind: 'package', name: 'dsh-navigation-test' } })
    expect(typeof entry.component).toBe('function')
    const title = b.slots.entries('shell.mobile.header.title')[0]!
    expect(title.component).toBe(PluginManagerTitle)
    expect(title.store).toBe(entry.store)
    expect(entry.options).toMatchObject({ key: PANEL_ID })
    expect(entry.locale).toBe(NS)
    // The sidebar entry addresses the page by the same id and speaks the dictionary.
    const icon = b.slots.entries('sidebar.panellist')[0]!
    expect(icon.component).toBe(PluginsPanelIcon)
    const unread = () => { throw new Error('The sidebar icon must not read application state') }
    const glyph = render(<PluginsPanelIcon size={18} active={false}
      usePanelInfo={unread} useSessions={unread} useWorkspaces={unread} useRemoteAccess={unread} />)
    expect(glyph.container.querySelector('svg')?.getAttribute('width')).toBe('18')
    expect(icon.options).toMatchObject({ id: PANEL_ID, order: 0 })
    expect(icon.locale).toBe(NS)
    expect(resolveSlotLabel(icon.options.label)).toBe('插件')
    // The page declares the slots a plugin's configuration arrives through, and binds their projection beside its state.
    expect(b.slots.spec('plugins.item')).toMatchObject({ kind: 'list', scope: 'root' })
    expect(b.slots.spec('plugins.bundle.config')).toMatchObject({ kind: 'keyed', scope: 'root' })
    expect(b.slots.spec('plugins.row.config')).toMatchObject({ kind: 'keyed', scope: 'root' })
    for (const name of ['plugins.detail.actions', 'plugins.detail.badge', 'plugins.detail.section'] as const) {
      expect(b.slots.spec(name)).toMatchObject({ kind: 'list', scope: 'root' })
    }
    const injected: object = entry.inject!()
    const face = injected as PluginManagerFace
    const overlay = b.slots.entries('shell.overlay')[0]!
    expect(overlay.component).toBe(PluginRefreshToast)
    expect(overlay.options).toMatchObject({ id: 'plugin-manager.refresh-toast' })
    expect(overlay.locale).toBe(NS)
    const overlayInjected: object = overlay.inject!()
    const overlayFace = overlayInjected as PluginRefreshToastFace
    expect(overlayFace.hooks.pluginManager).toBe(face.hooks.pluginManager)
    expect(overlayFace.dismissNotice).toBe(face.dismissNotice)
    expect(Object.keys(overlayFace).sort()).toEqual(['dismissNotice', 'hooks'])
    expect(Object.keys(overlayFace.hooks)).toEqual(['pluginManager'])
    const text = { en: 'Local tools', zh: '本地工具' }
    expect(face.resolveText(text)).toBe('本地工具')
    b.locale.setLocale('en')
    expect(face.resolveText(text)).toBe('Local tools')
    b.locale.setLocale('zh')
    expect(face.hooks.configLedger.getSnapshot()).toEqual({ items: [], bundles: new Set(), rows: new Set() })
    // Page diagnostics expose the module system's sync state and route its retry.
    expect(face.hooks.clientSync).toBe(b.clientSync)
    face.retryClient()
    expect(b.retryClient).toHaveBeenCalledTimes(1)
    // A Host change before the first render is not a reason to read.
    b.remote.$dispatch('plugin-manager/changed', [{ reason: 'install' }])
    b.ctx.emit('connection/reset')
    await Promise.resolve()
    expect(b.list).not.toHaveBeenCalled()
    face.ensure()
    await vi.waitFor(() => { expect(face.hooks.pluginManager.getSnapshot().status).toBe('ready') })
    expect(b.list).toHaveBeenCalledTimes(1)
    b.remote.$dispatch('plugin-manager/changed', [{ reason: 'bundle' }])
    await vi.waitFor(() => { expect(b.list).toHaveBeenCalledTimes(2) })
    b.ctx.emit('connection/reset')
    await vi.waitFor(() => { expect(b.list).toHaveBeenCalledTimes(3) })

    // Install output folds into an open run only.
    face.openInstall()
    face.editInstallSpec('pkg')
    b.remote.$dispatch('plugin-manager/install-log', [{ jobId: 'j', argv: ['pnpm', 'add', 'pkg'], cwd: '/p', stream: 'stdout', text: 'early' }])
    b.remote.$dispatch('plugin-manager/install-state', [{ requestId: 'foreign', phase: 'installing' }])
    expect(face.hooks.pluginManager.getSnapshot().install.runs).toEqual([])

    await fiber.dispose()
    expect(b.ctx.get('pluginNavigation')).toBeUndefined()
    expect(b.slots.entries('main')).toHaveLength(0)
    expect(b.slots.entries('shell.overlay')).toHaveLength(0)
    expect(b.slots.entries('sidebar.panellist')).toHaveLength(0)
    b.remote.$dispatch('plugin-manager/changed', [{ reason: 'install' }])
    await Promise.resolve()
    expect(b.list).toHaveBeenCalledTimes(3)
  })
})
