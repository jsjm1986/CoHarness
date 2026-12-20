/** The Deployment view uses the real Admin URL builder, response parser and restart transport. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { ResourceDiagnosticsPage, ResourceDiagnosticsCursor, ResourceReservation } from '../../../src/resource-diagnostics.ts'
import type { RuntimeId, RuntimeNodeId } from '../api.ts'
import { bindAdminPath } from '../computer-target.ts'
import { ResourceDiagnosticsSection } from './ResourceDiagnosticsSection.tsx'

const nodeId = 'c757ff8d-a5ef-4d3e-83c4-13dffac7cc20' as RuntimeNodeId
const runtimeId = 'c16dee74-4cd7-40fc-820f-32dc7e609221' as RuntimeId
const second = 'second/+=' as ResourceDiagnosticsCursor
const page: ResourceDiagnosticsPage = {
  nodeId, nodeName: 'qa-node', credits: 0, reason: 'stale',
  sample: { cpu: 0.62, memory: 'warning', ageMs: 12000, eventLoopMs: 22 },
  limits: { cpuTarget: 0.8, eventLoopTargetMs: 150, linuxMemoryReserveRatio: 0.2, staleMs: 9000,
    maxWaitMs: 60000, uncertainWarningMs: 30000 },
  totals: { active: 3, queued: 1, uncertain: 2 },
  rejected: 10, rejections: { 'nested-capacity': 3, 'queue-bytes': 1, 'project-queue-full': 4 },
  owners: [{ runtimeId, generation: 18, kind: 'user', name: 'TestUser', ownerId: 7, restartable: true,
    active: 3, queued: 1, uncertain: 2, oldestActiveMs: 27000, oldestQueuedMs: 1250, oldestUncertainMs: 30000 }],
  reservations: [], nextCursor: null,
}
const operation: ResourceReservation = {
  sequence: 10, kind: 'model', state: 'uncertain', ageMs: 45000, uncertainMs: 31000,
  operationId: 'private-operation-id' as ResourceReservation['operationId'],
  sessionId: 'private-session-id' as ResourceReservation['sessionId'],
}
const endpoint = '/admin/api/performance/resources'
const request = vi.fn<typeof fetch>()
let dispose: () => void

// Keep Vite's first transform outside the DOM wait. The browser test exercises cold loading.
beforeAll(async () => { await import('./ResourceDiagnosticsPanel.tsx') })

beforeEach(() => {
  dispose = bindAdminPath(() => '/admin/computers/' + nodeId + '/deployment')
  vi.stubGlobal('localStorage', { getItem: () => 'zh' })
  vi.stubGlobal('fetch', request)
})
afterEach(() => {
  cleanup()
  dispose()
  request.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }))
}

function open() {
  const view = render(<ResourceDiagnosticsSection key={nodeId} nodeId={nodeId} />)
  expect(request).not.toHaveBeenCalled()
  click('查看资源准入')
  return view
}

it('reads the selected computer on demand, separates uncertain work, and redacts identities when copying the summary', async () => {
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
  request.mockResolvedValueOnce(Response.json({ ...page, nextCursor: second }))
  open()
  await screen.findByText('样本已过期')
  expect(request).toHaveBeenCalledExactlyOnceWith(endpoint + '?dshNode=' + nodeId,
    expect.objectContaining({ cache: 'no-store', credentials: 'same-origin' }))
  for (const text of ['偏高', '排队中 1', '运行中 3', '未确认结束 2', '未分类 2', '会话或上级会话仍占用同类资源 3', '排队数据超限 1',
    '项目队列已满 4', '最长 30s', '长时间未确认结束']) expect(screen.getByText(text)).toBeTruthy()
  click('复制本页诊断')
  await screen.findByText('已复制')
  const report = copy.mock.calls[0]![0]
  expect(JSON.parse(report)).toMatchObject({ nodeId, totals: page.totals, owners: [{ runtimeId, generation: 18 }] })
  for (const excluded of [second, 'TestUser', 'ownerId', 'qa-node']) expect(report).not.toContain(excluded)
  expect(request).toHaveBeenCalledTimes(1)
})

it('binds owner and operation cursors to separate queries, restores the owner page and keeps IDs out of the report', async () => {
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
  const details = { ...page, owners: [], reservations: [operation], nextCursor: second }
  for (const body of [{ ...page, owners: [], nextCursor: second }, page, details, {
    ...details, reservations: [{ ...operation, state: 'active', uncertainMs: null, operationId: null }], nextCursor: null,
  }, page]) request.mockResolvedValueOnce(Response.json(body))
  open()
  await screen.findByText('下一页')
  click('下一页')
  await screen.findByText('查看明细')
  click('查看明细')
  await screen.findByText('private-session-id')
  expect(screen.getByText('未确认时长 31s')).toBeTruthy()
  expect(screen.getByText('长时间未确认结束')).toBeTruthy()
  click('复制操作 ID')
  expect(copy).toHaveBeenCalledExactlyOnceWith(operation.operationId)
  click('复制本页诊断')
  expect(copy.mock.calls[1]![0]).not.toContain('private-')
  click('下一页')
  await screen.findByText('运行中')
  expect(screen.queryByText('复制操作 ID')).toBeNull()
  click('返回 Runtime 列表')
  await screen.findByText('查看明细')
  const parts = ['cursor=second%2F%2B%3D', 'runtimeId=' + runtimeId, 'generation=18']
  expect(request.mock.calls.map(([url]) => url)).toEqual(['', parts[0] + '&', parts.slice(1).join('&') + '&',
    parts.join('&') + '&', parts[0] + '&'].map(query => endpoint + '?' + query + 'dshNode=' + nodeId))
})

it('ignores late replies after collapse and removes the old computer when switching nodes', async () => {
  const delayed = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(Response.json({ ...page, nodeName: 'newer' }))
  const view = open()
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  click('收起资源准入')
  expect(request.mock.calls[0]![1]?.signal?.aborted).toBe(true)
  click('查看资源准入')
  delayed.resolve(Response.json(page))
  await screen.findByText('newer')
  expect(screen.queryByText('qa-node')).toBeNull()
  click('重启 Runtime')
  view.rerender(<ResourceDiagnosticsSection key="another" nodeId={'ceffc3b1-a087-44fd-96de-01bf64a3daf0' as RuntimeNodeId} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('newer')).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
})

it('requires a new review after a rejected write and locks navigation until the approved generation is settled', async () => {
  const pending = Promise.withResolvers<Response>()
  request.mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(Response.json({ error: 'conflict' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json(page)).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(Response.json({ ...page, owners: [] }))
  open()
  await screen.findByText('重启 Runtime')
  click('重启 Runtime')
  click('取消')
  expect(request).toHaveBeenCalledTimes(1)
  click('重启 Runtime')
  click('确认重启')
  await screen.findByText(/刷新后重新核对代次/)
  expect(screen.queryByText('重启 Runtime')).toBeNull()
  click('刷新资源准入')
  await screen.findByText('重启 Runtime')
  click('重启 Runtime')
  click('确认重启')
  for (const name of ['确认重启', '取消', '收起资源准入']) expect(screen.getByRole('button', { name })).toHaveProperty('disabled', true)
  expect(request.mock.calls[3]).toEqual([`/admin/api/runtimes/${runtimeId}/restart?dshNode=${nodeId}&dshRuntime=${runtimeId}`,
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ generation: 18 }) })])
  pending.resolve(Response.json({}))
  await screen.findByText(/已提交重启请求/)
  await screen.findByText('当前没有已登记的 Runtime 或网关任务')
  expect(request).toHaveBeenCalledTimes(5)
})

it('blocks mismatched and malformed pages and clears diagnostics when permission expires', async () => {
  request.mockResolvedValueOnce(Response.json({ ...page, nodeId: runtimeId }))
    .mockResolvedValueOnce(Response.json({ ...page, owners: [{ ...page.owners[0], generation: 1.5 }] }))
    .mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(Response.json({ error: 'denied' }, { status: 403 }))
  open()
  for (let index = 0; index < 2; index++) {
    await screen.findByText(/与所选电脑不符/)
    expect(screen.queryByText('重启 Runtime')).toBeNull()
    click('刷新资源准入')
  }
  await screen.findByText('重启 Runtime')
  click('刷新资源准入')
  await screen.findByText(/检查管理员权限/)
  expect(screen.queryByText('重启 Runtime')).toBeNull()
  expect(screen.queryByText('复制本页诊断')).toBeNull()
})

it('shows missing readings and legacy uncertainty in English without offering a restart on a gateway job', async () => {
  vi.stubGlobal('localStorage', { getItem: () => 'en' })
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('no clipboard access'))
  request.mockResolvedValueOnce(Response.json({ ...page, reason: 'unavailable', sample: null,
    owners: [{ ...page.owners[0], runtimeId: null, kind: 'gateway', restartable: false, oldestUncertainMs: null }] }))
  render(<ResourceDiagnosticsSection nodeId={nodeId} />)
  click('View resource admission')
  await screen.findByText('No sample available')
  expect(screen.getByText('Execution unavailable on this computer')).toBeTruthy()
  expect(screen.getByText('Duration unknown')).toBeTruthy()
  expect(screen.queryByText('Completion overdue')).toBeNull()
  expect(screen.queryByText('View details')).toBeNull()
  expect(screen.queryByText('Restart Runtime')).toBeNull()
  click('Copy page diagnostics')
  const text = await screen.findByRole('textbox', { name: /Clipboard unavailable/ })
  expect(text).toHaveProperty('readOnly', true)
})

it('allows inspection of a non-restartable generation and returns to a fresh list when that generation disappears', async () => {
  request.mockResolvedValueOnce(Response.json({ ...page,
    owners: [{ ...page.owners[0], restartable: false, oldestUncertainMs: 20000 }] }))
    .mockResolvedValueOnce(Response.json({ error: 'runtime-catalog/not-found' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ ...page, credits: 3, reason: null, owners: [] }))
  open()
  await screen.findByText('查看明细')
  expect(screen.queryByText('重启 Runtime')).toBeNull()
  expect(screen.queryByText('长时间未确认结束')).toBeNull()
  click('查看明细')
  await screen.findByText(/已找不到该代次/)
  click('返回 Runtime 列表')
  await screen.findByText('本轮有可用额度')
  expect(screen.queryByText('查看明细')).toBeNull()
})

it('distinguishes an older Gateway, a missing first sample and a protected Runtime', async () => {
  request.mockResolvedValueOnce(Response.json({}, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ ...page, sample: null }))
    .mockResolvedValueOnce(Response.json({ error: 'steward-reserved' }, { status: 409 }))
  open()
  await screen.findByText(/检查网关版本/)
  click('刷新资源准入')
  await screen.findByText('尚无资源样本')
  expect(screen.queryByText('样本已过期')).toBeNull()
  click('重启 Runtime')
  const dialog = screen.getByRole('dialog')
  expect(dialog.textContent).toContain(nodeId)
  expect(dialog.textContent).toContain(runtimeId)
  expect(dialog.textContent).toContain('第 18 代')
  click('确认重启')
  await screen.findByText(/维护空间的 Runtime 受保护/)
  expect(screen.queryByText('重启 Runtime')).toBeNull()
})
