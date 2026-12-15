/** Scope changes discard private workflow state before the next runtime can answer. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import * as api from '../api.ts'
import { PendingEditsProvider } from '../pending-edits.tsx'
import { runtimeFixture, runtimePageFixture } from '../components/runtime-fixture.ts'
import { pluginManagementRemote } from '../plugins/transport.ts'
import type { PluginManagementRemote } from '../plugins/transport.ts'
import type { PluginInfo, PluginManagementCatalog } from '../../../../packages/boot/plugin-manager/src/types.ts'
import { StrictMode } from 'react'
import { PluginsPage } from './PluginsPage.tsx'

vi.mock('../api.ts', () => ({
  getAdminComputerContext: vi.fn(), listRuntimeEnvironments: vi.fn(), listUserRuntimes: vi.fn(),
  getRuntimeAllocationPolicy: vi.fn(), saveRuntimeAllocationPolicy: vi.fn(), allocateUserRuntime: vi.fn(), operateRuntime: vi.fn(),
  listUsers: vi.fn(), listProjects: vi.fn(), pluginManagementTarget: vi.fn(),
  getPluginPolicy: vi.fn(), setPluginPolicy: vi.fn(),
  pluginManagementState: vi.fn(), pluginManagementSaveState: vi.fn(), pluginManagementOverview: vi.fn(async () => []),
  pluginInventoryList: vi.fn(async () => []),
}))
vi.mock('../plugins/transport.ts', () => ({ pluginManagementRemote: vi.fn() }))
afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const target: api.PluginManagementTarget = { nodeId: 'node-a', target: { kind: 'user', id: 1, runtimeId: runtimeFixture('user', 1).id }, generation: 3 }
let remoteFixture: PluginManagementRemote
const stateView: api.PluginManagementState = {
  revision: '2',
  state: { entries: [], bundles: ['core'] },
  appliedRevision: '2',
  generation: 3,
  observed: { entries: [], bundles: ['core'] },
}
beforeEach(() => {
  vi.resetAllMocks()
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) },
    removeItem: (key: string) => { storage.delete(key) },
  })
  vi.mocked(api.getAdminComputerContext).mockResolvedValue({ nodeId: 'node-a' as api.RuntimeNodeId, name: 'Computer A', forwardingEnabled: true })
  vi.mocked(api.listUserRuntimes).mockImplementation(async id => runtimePageFixture('user', id))
  vi.mocked(api.listRuntimeEnvironments).mockResolvedValue(runtimePageFixture('project', 7))
  vi.mocked(api.getRuntimeAllocationPolicy).mockResolvedValue({ revision: '0', maxTotal: 8, maxPerNode: 4, source: 'organization' })

  vi.mocked(api.listUsers).mockResolvedValue([{ id: 1, displayName: 'Alice' } as api.AdminUser])
  vi.mocked(api.listProjects).mockResolvedValue([{ id: 7, name: 'Shared' } as api.Project])
  vi.mocked(api.pluginManagementTarget).mockImplementation(async (kind, id, _signal, runtimeId) => ({ ...target, target: { kind, id, runtimeId } }))
  vi.mocked(api.pluginManagementState).mockResolvedValue(stateView)
  vi.mocked(api.getPluginPolicy).mockImplementation(async (kind, id) => ({ kind, id, enabled: true, revision: '2' }))
  const unused = vi.fn(async () => { throw new Error('unexpected mutation') })
  remoteFixture = {
    settings: { describe: vi.fn(async () => ({ ok: true as const, value: { writable: true, hasDocument: false, namespaces: [] } })), mutate: unused },
    pluginInventory: { list: vi.fn(async () => ({ ok: true as const, value: { managementAvailable: true, entries: [] } })) },
    pluginManager: {
      catalog: vi.fn(async () => ({ ok: true as const, value: { managementAvailable: true, manage: true, bundles: [], plugins: [] } })),
      listPlugins: vi.fn(async () => ({ ok: true as const, value: [] })),
      listBundles: vi.fn(async () => ({ ok: true as const, value: [] })),
      inspect: unused, setPluginEnabled: unused, setBundleEnabled: unused,
      describePluginConfig: unused, setPluginConfig: unused,
      installBundle: unused, cancelInstall: unused, removeBundle: unused,
      registries: vi.fn(async () => ({ ok: true as const, value: { registry: null, fallbackRegistries: [], resolved: null } })),
      waitForInstall: unused,
    },
    pluginRegistryProbe: { fastest: unused },
  }
  vi.mocked(pluginManagementRemote).mockReturnValue(remoteFixture)
})
async function chooseUser() {
  const user = userEvent.setup()
  await waitFor(() => expect(screen.getByLabelText('插件管理对象').querySelector('option[value="user:1"]')).toBeTruthy())
  await user.selectOptions(screen.getByLabelText('插件管理对象'), 'user:1')
  return user
}
it('ignores a late old target and never mounts a stopped runtime', async () => {
  const pending = Promise.withResolvers<api.PluginManagementTarget>()
  vi.mocked(api.pluginManagementTarget).mockImplementation((kind, id, _signal, runtimeId) => kind === 'user' ? pending.promise : Promise.resolve({ ...target, target: { kind, id, runtimeId }, generation: null }))
  render(<PluginsPage />)
  const user = await chooseUser()
  const signal = vi.mocked(api.pluginManagementTarget).mock.calls[0]![2]!
  await user.selectOptions(screen.getByLabelText('插件管理对象'), 'project:7')
  expect(signal.aborted).toBe(true)
  expect((await screen.findAllByText(/实例未运行/)).length).toBeGreaterThan(0)
  await act(async () => { pending.resolve(target); await pending.promise })
  expect(pluginManagementRemote).not.toHaveBeenCalled()
})
it('shows the selected owner qualification inside the management-object section', async () => {
  render(<PluginsPage />)
  await chooseUser()
  await waitFor(() => expect(api.getPluginPolicy).toHaveBeenCalledWith('user', 1, expect.anything()))
  expect(await screen.findByText('已授权')).toBeTruthy()
  expect(screen.getByText('允许此用户在个人空间管理插件')).toBeTruthy()
})
it('removes the active workflow and aborts its stream when authorization is revoked', async () => {
  render(<PluginsPage />)
  const user = await chooseUser()
  await user.click(await screen.findByRole('button', { name: '添加插件' }))
  expect(screen.getByRole('dialog')).toBeTruthy()
  const calls = vi.mocked(pluginManagementRemote).mock.calls
  // The matrix and the live manager each own a remote; only the page's binding-clearing callback removes the workflow.
  act(() => { calls.forEach(call => call[3]?.('管理权限已撤销')) })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('button', { name: '添加插件' })).toBeNull()
  expect(calls.every(call => call[1].aborted)).toBe(true)
  expect(screen.getByText('管理权限已撤销')).toBeTruthy()
})
it('aborts the previous workflow on a scope switch and aborts the next on unmount', async () => {
  const view = render(<PluginsPage />)
  const user = await chooseUser()
  await screen.findByRole('button', { name: '添加插件' })
  const firstSignals = vi.mocked(pluginManagementRemote).mock.calls.map(call => call[1])
  await user.selectOptions(screen.getByLabelText('插件管理对象'), 'project:7')
  await waitFor(() => expect(vi.mocked(pluginManagementRemote).mock.calls.length).toBeGreaterThan(firstSignals.length))
  expect(firstSignals.every(signal => signal.aborted)).toBe(true)
  const last = vi.mocked(pluginManagementRemote).mock.calls.at(-1)!
  expect(last[0].target).toEqual({ kind: 'project', id: 7, runtimeId: runtimeFixture('project', 7).id })
  view.unmount()
  expect(vi.mocked(pluginManagementRemote).mock.calls.every(call => call[1].aborted)).toBe(true)
})
async function openOfficialSettings() {
  const namespaces = ['alpha', 'beta', 'gamma', 'delta'].map(ns => ({
    ns, revision: 2, writable: true, applies: 'live' as const, secrets: [],
    schema: Schema.object({ caption: Schema.string() }).toJSON(), value: { caption: 'original' },
  }))
  vi.mocked(remoteFixture.settings.describe).mockResolvedValue({
    ok: true, value: { writable: true, hasDocument: true, namespaces },
  })
  const catalog: PluginManagementCatalog = {
    managementAvailable: true, manage: true, plugins: [], bundles: [{
      name: 'tools', installed: true, optional: false, enabled: false, removable: true, rows: [], overrides: [],
    }],
  }
  vi.mocked(remoteFixture.pluginManager.catalog).mockResolvedValue({ ok: true, value: catalog })
  render(<PendingEditsProvider><PluginsPage /></PendingEditsProvider>)
  await chooseUser()
  fireEvent.click(await screen.findByRole('button', { name: '查看 alpha' }))
  return { input: screen.getByLabelText('caption'), view: namespaces[0]!, catalog }
}

it.each(['收起 alpha', '返回插件列表', '查看 beta', '查看 tools'])('protects official settings when pressing %s', async name => {
  const { input } = await openOfficialSettings()
  fireEvent.change(input, { target: { value: 'draft' } })
  fireEvent.click(screen.getByRole('button', { name }))
  expect(screen.queryByDisplayValue('draft')).toBe(input)
  expect(screen.getByRole('dialog', { name: '保留当前编辑' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '留在当前页面' }))
  fireEvent.click(screen.getByRole('button', { name: '放弃草稿' }))
  fireEvent.click(screen.getByRole('button', { name }))
  expect(input.isConnected).toBe(false)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(remoteFixture.settings.mutate).not.toHaveBeenCalled()
})

it.each(['text', 'status'])('protects official settings only when a %s filter would hide the draft', async kind => {
  const { input } = await openOfficialSettings()
  fireEvent.change(input, { target: { value: 'draft' } })
  const text = screen.getByRole('searchbox', { name: '搜索插件' })
  const status = screen.getByRole('combobox', { name: '全部' })
  fireEvent.change(text, { target: { value: 'alp' } })
  fireEvent.change(status, { target: { value: 'disabled' } })
  expect(screen.queryByRole('dialog')).toBeNull()
  if (kind === 'text') fireEvent.change(text, { target: { value: 'beta' } })
  else fireEvent.change(status, { target: { value: 'enabled' } })
  expect(screen.queryByDisplayValue('draft')).toBe(input)
  expect(screen.getByRole('dialog', { name: '保留当前编辑' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '留在当前页面' }))
  expect(text).toHaveProperty('value', 'alp')
  expect(status).toHaveProperty('value', 'disabled')
  expect(remoteFixture.settings.mutate).not.toHaveBeenCalled()
})

it('protects official settings during a save and permits collapse after acknowledgment', async () => {
  const { input, view } = await openOfficialSettings()
  const write = Promise.withResolvers<Awaited<ReturnType<PluginManagementRemote['settings']['mutate']>>>()
  vi.mocked(remoteFixture.settings.mutate).mockReturnValueOnce(write.promise)
  fireEvent.change(input, { target: { value: 'draft' } })
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }))
  fireEvent.click(screen.getByRole('button', { name: '收起 alpha' }))
  expect(screen.queryByDisplayValue('draft')).toBe(input)
  fireEvent.click(screen.getByRole('button', { name: '留在当前页面' }))
  await act(async () => {
    write.resolve({ ok: true, value: { ...view, revision: 3, value: { caption: 'draft' } } })
  })
  fireEvent.click(screen.getByRole('button', { name: '收起 alpha' }))
  expect(input.isConnected).toBe(false)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(remoteFixture.settings.mutate).toHaveBeenCalledTimes(1)
})

it('allows filtering and switching clean official settings with a separate startup draft', async () => {
  const { input } = await openOfficialSettings()
  fireEvent.click(screen.getByLabelText('启动时启用 core'))
  expect(screen.getByText('启动时 · 1 项变更待保存')).toBeTruthy()
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索插件' }), { target: { value: 'beta' } })
  expect(input.isConnected).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: '查看 beta' }))
  expect(screen.getByRole('heading', { name: 'beta' })).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText('启动时 · 1 项变更待保存')).toBeTruthy()
})

it('keeps edited official settings visible when a live refresh changes filter membership', async () => {
  const { input, catalog } = await openOfficialSettings()
  fireEvent.change(screen.getByRole('combobox', { name: '全部' }), { target: { value: 'disabled' } })
  fireEvent.change(input, { target: { value: 'draft' } })
  vi.mocked(remoteFixture.pluginManager.catalog).mockResolvedValue({
    ok: true, value: { ...catalog, plugins: [livePlugin('alpha')] },
  })
  fireEvent.focus(window)
  await screen.findByRole('switch', { name: '当前启用 alpha' })
  expect(screen.getByDisplayValue('draft')).toBe(input)
  fireEvent.click(screen.getByRole('button', { name: '放弃草稿' }))
  expect(input.isConnected).toBe(false)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('shares one startup draft between the folded matrix and the save bar', async () => {
  vi.mocked(api.pluginManagementSaveState).mockResolvedValue({ ...stateView, revision: '3' })
  render(<PluginsPage />)
  await chooseUser()
  // The entry-level matrix folds behind the advanced summary; the lifecycle line leads the section.
  expect(document.querySelector('details.pluginAdvanced > summary')?.textContent).toContain('高级：组成视图')
  expect(screen.getByText(/插件的生命周期/)).toBeTruthy()
  await waitFor(() => expect(screen.getByLabelText('启动时启用 core')).toBeTruthy())
  // A startup edit on the matrix raises the shared draft bar the friendly list writes to as well.
  fireEvent.click(screen.getByLabelText('启动时启用 core'))
  await waitFor(() => expect(screen.getByText('启动时 · 1 项变更待保存')).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: '放弃修改' }))
  await waitFor(() => expect(screen.queryByText(/项变更待保存/)).toBeNull())
  fireEvent.click(screen.getByLabelText('启动时启用 core'))
  await waitFor(() => expect(screen.getByText('启动时 · 1 项变更待保存')).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: '保存插件组成' }))
  await waitFor(() => expect(api.pluginManagementSaveState).toHaveBeenCalledWith(
    { target: { kind: 'user', id: 1, runtimeId: runtimeFixture('user', 1).id }, revision: '2', state: { entries: [], bundles: [] } }))
  await waitFor(() => expect(screen.queryByText(/项变更待保存/)).toBeNull())
})
it('rejects a different target before exposing any management action', async () => {
  vi.mocked(api.pluginManagementTarget).mockResolvedValue({ ...target, target: { kind: 'project', id: 7 } })
  render(<PluginsPage />)
  await chooseUser()
  expect(await screen.findByText(/实例与所选范围不一致/)).toBeTruthy()
  expect(pluginManagementRemote).not.toHaveBeenCalled()
})

const livePlugin = (patchId: string, enabled = true): PluginInfo => ({
  entryId: `include:${patchId}` as PluginInfo['entryId'], patchId,
  moduleName: `dsh-${patchId}`, enabled, fiberPhase: 'active',
})

async function openBundleSettings() {
  const plugin = livePlugin('outline')
  const namespaces = ['notebook', 'notebook#outline'].map(ns => ({
    ns, label: ns === 'notebook' ? '包设置' : '条目设置', revision: 3, applies: 'live' as const, secrets: [],
    schema: Schema.object({ caption: Schema.string() }).toJSON(), value: { caption: ns },
  }))
  vi.mocked(remoteFixture.settings.describe).mockResolvedValue({
    ok: true, value: { writable: true, hasDocument: true, namespaces },
  })
  vi.mocked(remoteFixture.pluginManager.catalog).mockResolvedValue({ ok: true, value: {
    managementAvailable: true, manage: true, plugins: [plugin], bundles: [{
      name: 'notebook', installed: true, optional: false, enabled: true, removable: true, overrides: [],
      rows: [{ rowId: 'outline', moduleName: plugin.moduleName, entryId: plugin.entryId }],
    }],
  } })
  remoteFixture.pluginManager.describePluginConfig = vi.fn(async () => ({ ok: true as const, value: { config: null } }))
  render(<PendingEditsProvider><PluginsPage /></PendingEditsProvider>)
  await chooseUser()
  await screen.findByRole('button', { name: '查看 包设置' })
  fireEvent.click(screen.getByRole('button', { name: '查看 notebook' }))
  return plugin.entryId
}

it.each(['notebook', 'notebook#outline'])('opens the registered namespace %s in its package or row detail', async ns => {
  await openBundleSettings()
  const openRow = () => fireEvent.click(screen.getByRole('button', { name: '配置 dsh-outline' }))
  if (ns === 'notebook#outline') await act(async () => { openRow() })
  expect(screen.queryByLabelText<HTMLInputElement>('caption')?.value).toBe(ns)
  fireEvent.change(screen.getByLabelText('caption'), { target: { value: 'draft' } })
  if (ns === 'notebook') openRow()
  else fireEvent.click(screen.getByRole('button', { name: '返回 notebook' }))
  expect(screen.getByRole('dialog', { name: '保留当前编辑' })).toBeTruthy()
  expect(screen.getByDisplayValue('draft')).toBeTruthy()
  expect(remoteFixture.settings.mutate).not.toHaveBeenCalled()
})

async function openEntryConfig() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '配置 dsh-outline' })) })
  const section = screen.getByRole('heading', { name: '入口配置' }).closest('section')!
  return within(section)
}

it('keeps raw entry configuration unavailable until a failed read is retried successfully', async () => {
  const entryId = await openBundleSettings()
  const read = vi.mocked(remoteFixture.pluginManager.describePluginConfig)
  read.mockResolvedValueOnce({ ok: false, error: { code: 'offline', message: 'temporarily unavailable' } })
    .mockResolvedValueOnce({ ok: true, value: { config: { size: 12 } } })
  const section = await openEntryConfig()
  expect(read).toHaveBeenCalledExactlyOnceWith(entryId)
  expect(section.queryByRole('button', { name: '保存配置' })).toBeNull()
  expect(section.queryByLabelText('入口配置')).toBeNull()
  expect(section.getByRole('alert')).toBeTruthy()
  fireEvent.click(section.getByRole('button', { name: '重新读取配置' }))
  expect(await section.findByLabelText('入口配置')).toHaveProperty('value', JSON.stringify({ size: 12 }, null, 2))
  expect(read).toHaveBeenCalledTimes(2)
  expect(section.queryByRole('alert')).toBeNull()
  expect(section.getByRole('button', { name: '保存配置' })).toHaveProperty('disabled', false)
  expect(remoteFixture.pluginManager.setPluginConfig).not.toHaveBeenCalled()
})

it('makes raw entry configuration editable after a confirmed empty read', async () => {
  await openBundleSettings()
  const section = await openEntryConfig()
  expect(section.getByLabelText('入口配置')).toHaveProperty('value', '')
  expect(section.getByRole('button', { name: '保存配置' })).toHaveProperty('disabled', false)
  expect(remoteFixture.pluginManager.setPluginConfig).not.toHaveBeenCalled()
})

const catalogAnswer = (plugins: PluginInfo[] = []) => ({
  ok: true as const,
  value: { managementAvailable: true, manage: true, plugins, bundles: [] } satisfies PluginManagementCatalog,
})
function pendingCatalog() {
  const pending = Promise.withResolvers<Awaited<ReturnType<PluginManagementRemote['pluginManager']['catalog']>>>()
  onTestFinished(async () => {
    pending.resolve({ ok: false, error: { code: 'fixture-disposed', message: 'fixture disposed' } })
    await pending.promise
  })
  return pending
}

it('shares one admitted catalog with the advanced matrix without legacy reads or an idle refresh', async () => {
  const pending = pendingCatalog()
  vi.mocked(remoteFixture.pluginManager.catalog).mockReturnValueOnce(pending.promise)
  render(<PluginsPage />)
  await chooseUser()
  await waitFor(() => expect(remoteFixture.pluginManager.catalog).toHaveBeenCalledTimes(1))
  expect({
    state: vi.mocked(api.pluginManagementState).mock.calls.length,
    catalog: vi.mocked(remoteFixture.pluginManager.catalog).mock.calls.length,
    legacyPlugins: vi.mocked(remoteFixture.pluginManager.listPlugins).mock.calls.length,
    legacyBundles: vi.mocked(remoteFixture.pluginManager.listBundles).mock.calls.length,
  }).toEqual({ state: 1, catalog: 1, legacyPlugins: 0, legacyBundles: 0 })
  expect(remoteFixture.settings.describe).not.toHaveBeenCalled()
  await act(async () => { pending.resolve(catalogAnswer([livePlugin('catalog-entry')])); await pending.promise })
  expect(await screen.findByLabelText('当前启用 catalog-entry')).toBeTruthy()
  await waitFor(() => expect(remoteFixture.settings.describe).toHaveBeenCalledTimes(1))
  expect(api.pluginManagementState).toHaveBeenCalledTimes(1)
  expect(remoteFixture.pluginManager.listPlugins).not.toHaveBeenCalled()
  expect(remoteFixture.pluginManager.listBundles).not.toHaveBeenCalled()
})

it('refreshes the shared catalog and startup state after an advanced live write', async () => {
  vi.mocked(remoteFixture.pluginManager.catalog).mockResolvedValueOnce(catalogAnswer([livePlugin('advanced')]))
    .mockResolvedValue(catalogAnswer([livePlugin('advanced', false)]))
  vi.mocked(remoteFixture.pluginManager.setPluginEnabled).mockResolvedValue({
    ok: true, value: { changed: true, application: 'applied', stage: 'enable', target: 'advanced' },
  })
  render(<PluginsPage />)
  await chooseUser()
  fireEvent.click(await screen.findByLabelText('当前启用 advanced'))
  await waitFor(() => expect(remoteFixture.pluginManager.setPluginEnabled).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(remoteFixture.pluginManager.catalog).toHaveBeenCalledTimes(2))
  expect(screen.getByLabelText('当前启用 advanced')).toHaveProperty('checked', false)
  expect(api.pluginManagementState).toHaveBeenCalledTimes(2)
  expect(api.pluginManagementState).toHaveBeenLastCalledWith('user', 1, expect.any(AbortSignal), target.target.runtimeId)
  expect(remoteFixture.pluginManager.listPlugins).not.toHaveBeenCalled()
  expect(remoteFixture.pluginManager.listBundles).not.toHaveBeenCalled()
})

it('ignores an old catalog after a target switch even when the old request succeeds late', async () => {
  const old = pendingCatalog()
  vi.mocked(remoteFixture.pluginManager.catalog).mockReturnValueOnce(old.promise)
    .mockResolvedValue(catalogAnswer([livePlugin('new-target')]))
  render(<PluginsPage />)
  const user = await chooseUser()
  await waitFor(() => expect(remoteFixture.pluginManager.catalog).toHaveBeenCalledTimes(1))
  const oldSignal = vi.mocked(remoteFixture.pluginManager.catalog).mock.calls[0]![1]!
  await user.selectOptions(screen.getByLabelText('插件管理对象'), 'project:7')
  expect(await screen.findByLabelText('当前启用 new-target')).toBeTruthy()
  expect(oldSignal.aborted).toBe(true)
  await act(async () => { old.resolve(catalogAnswer([livePlugin('old-target')])); await old.promise })
  expect(screen.queryByLabelText('当前启用 old-target')).toBeNull()
  expect(screen.getByLabelText('当前启用 new-target')).toBeTruthy()
  expect(remoteFixture.pluginManager.listPlugins).not.toHaveBeenCalled()
})

it('drops a late admitted catalog after unmount or revoked authorization', async () => {
  const old = pendingCatalog()
  vi.mocked(remoteFixture.pluginManager.catalog).mockReturnValueOnce(old.promise)
  const page = render(<PluginsPage />)
  await chooseUser()
  await waitFor(() => expect(remoteFixture.pluginManager.catalog).toHaveBeenCalledTimes(1))
  act(() => { vi.mocked(pluginManagementRemote).mock.calls.forEach(call => call[3]('403 denied')) })
  expect(screen.getByText('403 denied')).toBeTruthy()
  const signal = vi.mocked(remoteFixture.pluginManager.catalog).mock.calls[0]![1]!
  expect(signal.aborted).toBe(true)
  page.unmount()
  await act(async () => { old.resolve(catalogAnswer([livePlugin('revoked')])); await old.promise })
  expect(remoteFixture.settings.describe).not.toHaveBeenCalled()
  expect(document.querySelector('[data-plugin-panel]')).toBeNull()
})

it.each(['retry', 'focus'] as const)('reports a cached plugin list until a successful %s read', async recovery => {
  const catalog = (name: string) => ({
    ok: true as const,
    value: {
      managementAvailable: true, manage: true, plugins: [], bundles: [{
        name, installed: true, optional: false, enabled: true, removable: true, overrides: [], rows: [],
      }],
    } satisfies PluginManagementCatalog,
  })
  vi.mocked(remoteFixture.pluginManager.catalog)
    .mockResolvedValueOnce(recovery === 'retry' ? catalog('cached') : catalogAnswer())
    .mockResolvedValueOnce({ ok: false, error: { code: 'offline', message: 'offline' } })
    .mockRejectedValueOnce(new Error('temporarily unavailable'))
    .mockResolvedValue(catalog('updated'))
  render(<PluginsPage />)
  await chooseUser()
  const cached = recovery === 'retry'
    ? await screen.findByRole('button', { name: '查看 cached' })
    : await screen.findByText('还没有安装任何插件。')
  const panel = within(cached.closest<HTMLElement>('[data-plugin-panel]')!)
  const refresh = panel.getByRole('button', { name: '刷新' })
  const previousList = () => recovery === 'retry'
    ? panel.queryByRole('button', { name: '查看 cached' })
    : panel.queryByText('还没有安装任何插件。')
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(400) }) }
  const message = '刷新失败，仍显示上次读取的插件列表。'
  for (let failure = 0; failure < 2; failure++) {
    fireEvent.click(refresh)
    expect(screen.queryByText(message)).toBeNull()
    await settle()
    expect(refresh).toHaveProperty('disabled', false)
    expect(previousList()).toBeTruthy()
    expect(screen.queryAllByRole('alert').map(alert => alert.textContent)).toEqual([message])
  }
  if (recovery === 'retry') fireEvent.click(refresh)
  else fireEvent.focus(window)
  await settle()
  expect(panel.getByRole('button', { name: '查看 updated' })).toBeTruthy()
  expect(previousList()).toBeNull()
  expect(screen.queryByText(message)).toBeNull()
})

it('retries a failed catalog on focus without legacy reads', async () => {
  vi.mocked(remoteFixture.pluginManager.catalog).mockResolvedValueOnce({ ok: false, error: { code: 'offline', message: 'offline' } })
    .mockResolvedValue(catalogAnswer([livePlugin('retry')]))
  render(<PluginsPage />)
  await chooseUser()
  const error = await screen.findByText('暂时无法读取插件。')
  expect(error.getAttribute('role')).toBe('alert')
  expect(screen.queryByText(/仍显示上次读取的插件列表/)).toBeNull()
  fireEvent.focus(window)
  expect(await screen.findByLabelText('当前启用 retry')).toBeTruthy()
  expect(error.isConnected).toBe(false)
  expect(remoteFixture.pluginManager.listPlugins).not.toHaveBeenCalled()
  expect(remoteFixture.pluginManager.listBundles).not.toHaveBeenCalled()
})

it('uses a fresh active catalog lifetime after StrictMode cleanup and aborts it on unmount', async () => {
  vi.mocked(remoteFixture.pluginManager.catalog).mockResolvedValue(catalogAnswer([livePlugin('strict-owner')]))
  const page = render(<StrictMode><PluginsPage /></StrictMode>)
  await chooseUser()
  expect(await screen.findByLabelText('当前启用 strict-owner')).toBeTruthy()
  const current = vi.mocked(remoteFixture.pluginManager.catalog).mock.calls.at(-1)![1]!
  expect(current.aborted).toBe(false)
  expect(remoteFixture.pluginManager.listPlugins).not.toHaveBeenCalled()
  expect(remoteFixture.pluginManager.listBundles).not.toHaveBeenCalled()
  page.unmount()
  expect(vi.mocked(remoteFixture.pluginManager.catalog).mock.calls.every(([, signal]) => signal?.aborted)).toBe(true)
})

it('does not refresh either owner from a previous target write that settles late', async () => {
  const applied = { ok: true as const, value: { changed: true, application: 'applied' as const, stage: 'enable' as const, target: 'previous' } }
  const write = Promise.withResolvers<typeof applied>()
  onTestFinished(async () => { write.resolve(applied); await write.promise })
  vi.mocked(remoteFixture.pluginManager.setPluginEnabled).mockReturnValueOnce(write.promise)
  vi.mocked(remoteFixture.pluginManager.catalog).mockResolvedValueOnce(catalogAnswer([livePlugin('previous')]))
    .mockResolvedValue(catalogAnswer([livePlugin('replacement')]))
  render(<PluginsPage />)
  const user = await chooseUser()
  fireEvent.click(await screen.findByLabelText('当前启用 previous'))
  await waitFor(() => expect(remoteFixture.pluginManager.setPluginEnabled).toHaveBeenCalledTimes(1))
  await user.selectOptions(screen.getByLabelText('插件管理对象'), 'project:7')
  expect(await screen.findByLabelText('当前启用 replacement')).toBeTruthy()
  await act(async () => { write.resolve(applied); await write.promise })
  expect(remoteFixture.pluginManager.catalog).toHaveBeenCalledTimes(2)
  expect(api.pluginManagementState).toHaveBeenCalledTimes(2)
  expect(screen.queryByLabelText('当前启用 previous')).toBeNull()
})

it('keeps the post-write state when the initial state request answers late', async () => {
  const initial = Promise.withResolvers<api.PluginManagementState>()
  onTestFinished(async () => { initial.resolve(stateView); await initial.promise })
  vi.mocked(api.pluginManagementState).mockReturnValueOnce(initial.promise)
    .mockResolvedValue({ ...stateView, revision: '7', appliedRevision: '7' })
  vi.mocked(remoteFixture.pluginManager.catalog).mockResolvedValue({ ok: true, value: {
    managementAvailable: true, manage: true, plugins: [], bundles: [{
      name: 'state-race', installed: true, optional: false, enabled: true, removable: true, rows: [], overrides: [],
    }],
  } })
  vi.mocked(remoteFixture.pluginManager.setBundleEnabled).mockResolvedValue({
    ok: true, value: { changed: true, application: 'applied', stage: 'enable', target: 'state-race' },
  })
  render(<PluginsPage />)
  await chooseUser()
  fireEvent.click(await screen.findByLabelText('启用 state-race'))
  expect(await screen.findByText(/已存启动配置 · 版本 7/)).toBeTruthy()
  expect(api.pluginManagementState).toHaveBeenCalledTimes(2)
  await act(async () => { initial.resolve(stateView); await initial.promise })
  expect(screen.getByText(/已存启动配置 · 版本 7/)).toBeTruthy()
  expect(screen.queryByText(/已存启动配置 · 版本 2/)).toBeNull()
})
