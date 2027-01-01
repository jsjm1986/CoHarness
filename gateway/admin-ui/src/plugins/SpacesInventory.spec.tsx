/** The cross-space inventory lists every space's reported composition, with a saved-state fallback. */
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as api from '../api.ts'
import { translatePlugin } from './presentation.ts'
import { SpacesInventory } from './SpacesInventory.tsx'

vi.mock('../api.ts', () => ({ pluginInventoryList: vi.fn(async () => []), pluginManagementState: vi.fn(), pluginManagementSaveState: vi.fn() }))
vi.mock('../language.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../language.ts')>()),
  adminLanguage: () => 'zh' as const,
}))

afterEach(() => { cleanup() })

const t = translatePlugin('zh')
const userSpace: api.PluginInventorySpaceRow = {
  target: { kind: 'user', id: 1, label: 'owner', steward: false },
  live: true, generation: 3, reportedAt: '2026-11-17T06:00:00.000Z',
  inventory: {
    bundles: [{
      name: '@team/collab-plugins', version: '1.3.0',
      meta: { title: { en: 'Collab tools', zh: '协作工具' } },
      enabled: true, installed: true, optional: false, removable: true,
      source: 'file:/home/owner/plugins/collab',
      rows: [{ rowId: 'rows', moduleName: '@team/collab-plugins/rows', entryId: 'entry-1' }],
      overrides: [],
    }, {
      name: '@deepseek-ai/dsh-web', version: '2.0.0', enabled: true,
      installed: false, optional: false, removable: false, rows: [], overrides: [],
    }],
    plugins: [
      { entryId: 'entry-1', moduleName: '@team/collab-plugins/rows', enabled: true, fiberPhase: 'active' },
      { entryId: 'entry-2', moduleName: 'cordis:manager', enabled: true, fiberPhase: 'active' },
      { entryId: 'entry-3', moduleName: 'broken/plugin', enabled: true, fiberPhase: 'failed' },
    ],
  },
  desired: null,
}
const savedOnlySpace: api.PluginInventorySpaceRow = {
  target: { kind: 'project', id: 7, label: 'Shared', steward: false },
  live: false, generation: null, reportedAt: null, inventory: null,
  desired: { entries: [{ id: 'row-one', name: '@deepseek-ai/dsh-web', disabled: false }], bundles: ['@deepseek-ai/dsh-base'] },
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(api.pluginInventoryList).mockResolvedValue([userSpace, savedOnlySpace])
})

it('lists every space with its reported composition summary and saved-state fallback', async () => {
  render(<SpacesInventory t={t} onPick={() => {}} />)
  await waitFor(() => expect(screen.getByText('owner')).toBeTruthy())
  expect(screen.getByText('2 个包 · 3 条目 · 1 异常')).toBeTruthy()
  expect(screen.getByText('Shared')).toBeTruthy()
  expect(screen.getAllByText(/保存的组合/).length).toBeGreaterThan(0)
})

it('expands a space to show bundle install sources and live row phases', async () => {
  const user = userEvent.setup()
  render(<SpacesInventory t={t} onPick={() => {}} />)
  const summary = await screen.findByText('owner')
  await user.click(summary)
  expect(screen.getByText('协作工具')).toBeTruthy()
  expect(screen.getByText('@1.3.0')).toBeTruthy()
  expect(screen.getAllByText('本地').length).toBeGreaterThan(0)
  expect(screen.getAllByText('@deepseek-ai/dsh-web').length).toBeGreaterThan(0)
  expect(screen.getAllByText('内置').length).toBeGreaterThan(0)
  await user.click(screen.getByText('运行时条目（3）'))
  expect(screen.getByText('broken/plugin')).toBeTruthy()
})

it('filters spaces by label, bundle name, localized title, or module name', async () => {
  const user = userEvent.setup()
  render(<SpacesInventory t={t} onPick={() => {}} />)
  await waitFor(() => expect(screen.getByText('owner')).toBeTruthy())
  await user.type(screen.getByLabelText('筛选空间或插件…'), 'collab')
  expect(screen.getByText('owner')).toBeTruthy()
  expect(screen.queryByText('Shared')).toBeNull()
  await user.clear(screen.getByLabelText('筛选空间或插件…'))
  await user.type(screen.getByLabelText('筛选空间或插件…'), '协作')
  expect(screen.getByText('owner')).toBeTruthy()
  expect(screen.queryByText('Shared')).toBeNull()
  await user.clear(screen.getByLabelText('筛选空间或插件…'))
  await user.type(screen.getByLabelText('筛选空间或插件…'), 'nothing-matches')
  expect(screen.getByText('没有匹配的空间或插件。')).toBeTruthy()
})

it('binds the target picker through the manage action without expanding the card', async () => {
  const user = userEvent.setup()
  const picks: string[] = []
  render(<SpacesInventory t={t} onPick={key => picks.push(key)} />)
  await waitFor(() => expect(screen.getByText('owner')).toBeTruthy())
  const disclosure = screen.getByRole('button', { name: /owner/u })
  await user.click(screen.getAllByText('管理')[0]!)
  expect(picks).toEqual(['user:1'])
  expect(disclosure.getAttribute('aria-expanded')).toBe('false')
})

const runtimeId = '180e20a9-c6fc-4894-8e22-1692cee5bb75' as api.RuntimeId
const offline: api.PluginInventorySpaceRow = {
  ...userSpace, live: false, generation: 4, target: { ...userSpace.target, runtimeId },
  diagnosis: { issue: 'runtime', readyRecorded: false, allocation: 'unknown', observed: 'stopped', stopReason: 'failed', report: 'historical',
    reportGeneration: 3, savedRevision: '14', appliedRevision: '13', failedEntries: 1, bundleErrors: 0 },
}

it('reads files only when expanded and keeps a historical failure separate from the current stop', async () => {
  const user = userEvent.setup()
  const pick = vi.fn()
  vi.mocked(api.pluginInventoryList).mockResolvedValue([offline, savedOnlySpace])
  vi.mocked(api.pluginManagementState).mockResolvedValue({
    generation: null, revision: '14', appliedRevision: '13',
    state: { entries: [{ id: 'report', disabled: false }], bundles: [] },
    observed: { entries: [{ id: 'report', disabled: true }], bundles: [] },
  })
  render(<SpacesInventory t={t} onPick={pick} />)
  await user.click(await screen.findByText('只看需关注的空间'))
  expect(screen.queryByText('Shared')).toBeNull()
  expect(screen.queryByText(/1 异常/)).toBeNull()
  expect(api.pluginManagementState).not.toHaveBeenCalled()
  await user.click(screen.getByText('运行异常'))
  expect(await screen.findByText(/历史清单 · 第 3 代/)).toBeTruthy()
  expect(screen.getByText(/report · .*开启.*关闭/)).toBeTruthy()
  expect(api.pluginManagementState).toHaveBeenCalledWith('user', 1, expect.any(AbortSignal), runtimeId)
  await user.click(screen.getByText('管理'))
  expect(pick).toHaveBeenCalledWith('user:1', runtimeId)
})

const desired = { entries: [{ id: 'report', disabled: false }], bundles: [] }
const held = {
  ...offline, desired, retry: '0d035b6f-55e8-4908-a49b-52951971a759' as api.PluginRetryId,
  diagnosis: { ...offline.diagnosis!, protection: { phase: 'paused', reason: 'process-exited' } as const },
}
const reviewed = { generation: null, revision: '14', appliedRevision: '13', state: desired, observed: desired }
const retryButton = { name: 'Allow one retry on next start' }

it('allows a held selection once with the reviewed identity, then refreshes without starting a Host', async () => {
  const user = userEvent.setup()
  vi.mocked(api.pluginInventoryList).mockResolvedValueOnce([held])
    .mockResolvedValueOnce([{ ...offline, diagnosis: { ...offline.diagnosis!, protection: { phase: 'pending' } }, desired }])
  vi.mocked(api.pluginManagementState).mockResolvedValue(reviewed)
  vi.mocked(api.pluginManagementSaveState).mockResolvedValue({ ...reviewed, revision: '15' })
  render(<SpacesInventory t={translatePlugin('en')} onPick={vi.fn()} />)
  await user.click(await screen.findByText('Startup on hold'))
  expect(await screen.findByText(/The process exited before it was ready/)).toBeTruthy()
  await user.click(await screen.findByRole('button', retryButton))
  expect(api.pluginManagementSaveState).toHaveBeenCalledTimes(1)
  expect(api.pluginManagementSaveState).toHaveBeenCalledWith({
    target: { kind: 'user', id: 1, runtimeId }, revision: '14', state: desired, retry: held.retry,
  })
  expect(await screen.findByText('Awaiting validation')).toBeTruthy()
  expect(screen.queryByText('Startup on hold')).toBeNull()
  expect(screen.queryByRole('button', retryButton)).toBeNull()
})

it.each([
  { cause: 'different files', row: held, state: { ...reviewed, observed: { entries: [], bundles: [] } }, message: /Files differ/ },
  { cause: 'a newer revision', row: held, state: { ...reviewed, revision: '15' }, message: /Status changed during the check/ },
  { cause: 'an unavailable retry', row: { ...held, retry: undefined }, state: reviewed, message: /Files match/ },
  { cause: 'a serving Host', row: { ...held, live: true, diagnosis: { ...held.diagnosis, observed: 'ready' as const } },
    state: { ...reviewed, generation: held.generation }, message: /Files match/ },
])('withholds the retry action for $cause', async ({ row, state, message }) => {
  const user = userEvent.setup()
  vi.mocked(api.pluginInventoryList).mockResolvedValue([row])
  vi.mocked(api.pluginManagementState).mockResolvedValue(state)
  render(<SpacesInventory t={translatePlugin('en')} onPick={vi.fn()} />)
  await user.click(await screen.findByText('Startup on hold'))
  expect(await screen.findByText(message)).toBeTruthy()
  if (row.live) expect(screen.getByRole('button', { expanded: true, name: /Startup on hold.*Running/ })).toBeTruthy()
  expect(screen.queryByRole('button', retryButton)).toBeNull()
  expect(api.pluginManagementSaveState).not.toHaveBeenCalled()
})

it('requires a fresh inventory after an unconfirmed retry even when the operator reopens the card', async () => {
  const user = userEvent.setup()
  vi.mocked(api.pluginInventoryList).mockResolvedValue([held])
  vi.mocked(api.pluginManagementState).mockResolvedValue(reviewed)
  vi.mocked(api.pluginManagementSaveState).mockRejectedValue(new Error('lost response'))
  render(<SpacesInventory t={translatePlugin('en')} onPick={vi.fn()} />)
  await user.click(await screen.findByText('Startup on hold'))
  await user.click(await screen.findByRole('button', retryButton))
  expect(await screen.findByText(/Retry permission is unconfirmed/)).toBeTruthy()
  await user.click(screen.getByText('owner'))
  await user.click(screen.getByText('owner'))
  expect((await screen.findByRole('button', retryButton)).hasAttribute('disabled')).toBe(true)
  expect(api.pluginManagementSaveState).toHaveBeenCalledTimes(1)
  expect(api.pluginInventoryList).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole('button', { name: 'Refresh' }))
  await user.click(await screen.findByText('Startup on hold'))
  expect((await screen.findByRole('button', retryButton)).hasAttribute('disabled')).toBe(false)
  expect(api.pluginManagementSaveState).toHaveBeenCalledTimes(1)
})

it('opens an exact Steward link without selecting another Runtime and never probes the fixed composition', async () => {
  const user = userEvent.setup()
  const steward = { ...userSpace, target: { ...userSpace.target, label: 'Steward A', steward: true }, diagnosis: offline.diagnosis }
  vi.mocked(api.pluginInventoryList).mockResolvedValue([steward, offline])
  vi.mocked(api.pluginManagementState).mockRejectedValue(new Error('private file path'))
  const original = location.href
  history.replaceState(null, '', '?runtime=' + runtimeId)
  try {
    render(<SpacesInventory t={translatePlugin('en')} onPick={vi.fn()} />)
    expect(await screen.findByText('File configuration unavailable')).toBeTruthy()
    expect(screen.queryByText(/private file/)).toBeNull()
    expect(screen.queryByText('Steward A')).toBeNull()
    await user.click(screen.getByText('Show all spaces'))
    await user.click(screen.getByText('Steward A'))
    expect(screen.getByText('Steward uses a fixed plugin configuration')).toBeTruthy()
    expect(screen.getAllByText('Manage')).toHaveLength(1)
    expect(api.pluginManagementState).toHaveBeenCalledTimes(1)
  } finally { history.replaceState(null, '', original) }
})
