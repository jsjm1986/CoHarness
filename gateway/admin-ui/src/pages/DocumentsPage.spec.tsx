import { act, cleanup, render, screen, within, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api.ts'
import { DocumentsPage } from './DocumentsPage.tsx'

vi.mock('../api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.ts')>()
  return {
    ...actual,
    applyAdminDocumentAction: vi.fn(),
    deleteAdminDocument: vi.fn(),
    getAdminDocument: vi.fn(),
    listAdminDocuments: vi.fn(),
    listAdminDocumentsPage: vi.fn(),
    listDocumentMetrics: vi.fn(),
    getProject: vi.fn(),
    listProjects: vi.fn(),
    listUsers: vi.fn(),
    transferAdminDocumentOwnership: vi.fn(),
  }
})

describe('DocumentsPage', () => {
  it('opens the mobile document detail with a named keyboard action', async () => {
    const document = (await api.listAdminDocuments())[0]!
    vi.mocked(api.getAdminDocument).mockResolvedValue({ document, history: [], copies: [] })
    render(<DocumentsPage />)
    const open = await screen.findByRole('button', { name: '查看详情 设计说明.md' })
    open.focus()
    await userEvent.keyboard('{Enter}')
    await screen.findByRole('dialog', { name: '设计说明.md' })
    expect(api.getAdminDocument).toHaveBeenCalledExactlyOnceWith(document.catalogId)
  })

  it.each([undefined, 0])('uses the same count and warning for legacy deletions with trash=%s', async (trash) => {
    vi.mocked(api.listDocumentMetrics).mockResolvedValueOnce({
      total: 7, active: 0, deleted: 7, ...trash === undefined ? {} : { trash },
      personal: 7, project: 0, bytes: 0, operations24h: 0, failures24h: 0,
    })
    render(<DocumentsPage />)
    const metric = (await screen.findByText('回收站', { selector: '.metric > span' })).parentElement
    await waitFor(() => { expect(metric?.querySelector('strong')?.textContent).toBe(String(trash ?? 7)) })
    expect(metric?.classList.contains('metric-warning')).toBe(trash === undefined)
  })

  it('does not describe an unread document catalog as empty', async () => {
    vi.mocked(api.listAdminDocuments).mockRejectedValueOnce(new Error('documents-unavailable'))
    render(<DocumentsPage />)
    expect((await screen.findByRole('alert')).textContent).toBe('documents-unavailable')
    expect(screen.queryByText('没有匹配的文档')).toBeNull()
    expect(screen.queryByText('0 条记录')).toBeNull()
  })
  afterEach(() => cleanup())

  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(api.listAdminDocumentsPage).mockImplementation(async () => ({ documents: await api.listAdminDocuments() }))
    vi.mocked(api.listUsers).mockResolvedValue([])
    vi.mocked(api.listProjects).mockResolvedValue([])
    vi.mocked(api.listAdminDocuments).mockResolvedValue([{
      catalogId: '11111111-1111-4111-8111-111111111111',
      scope: { kind: 'personal', label: '个人' },
      docId: 'doc-1',
      directoryId: 'dir-1',
      name: '设计说明.md',
      bytes: 1024,
      mediaType: 'text/markdown',
      modifiedAt: Date.parse('2026-08-25T00:00:00Z'),
      owner: null,
      ownerSource: 'upload',
      state: 'active',
      legacy: false,
      lineageRootId: null,
    }])
    vi.mocked(api.listDocumentMetrics).mockResolvedValue({
      total: 1,
      active: 1,
      deleted: 0,
      personal: 1,
      project: 0,
      bytes: 1024,
      operations24h: 0,
      failures24h: 0,
    })
  })

  it.each(['personal', 'project'] as const)('offers ownership transfer only for an active project document (%s)', async (kind) => {
    const row = (await api.listAdminDocuments())[0]!
    const document = { ...row, scope: kind === 'personal' ? row.scope : { kind: 'project' as const, id: 3, label: 'Shared' },
      owner: { id: 1, username: 'owner', displayName: 'Owner' } }
    vi.mocked(api.listAdminDocuments).mockResolvedValue([document])
    vi.mocked(api.getAdminDocument).mockResolvedValue({ document, history: [], copies: [] })
    vi.mocked(api.getProject).mockResolvedValue({ members: [{ userId: 1, username: 'owner', mode: 'rw' }, { userId: 2, username: 'member', mode: 'rw' }] } as Awaited<ReturnType<typeof api.getProject>>)
    vi.mocked(api.listUsers).mockResolvedValue([{ id: 1, displayName: 'Owner' }, { id: 2, displayName: 'Member' }, { id: 3, displayName: 'Outsider' }] as api.AdminUser[])
    render(<DocumentsPage />)
    fireEvent.click(await screen.findByRole('button', { name: '查看详情' }))
    const dialog = within(await screen.findByRole('dialog', { name: '设计说明.md' }))
    if (kind === 'personal') {
      expect(dialog.queryByRole('button', { name: '转移所有权' })).toBeNull()
      expect(dialog.getByText('所有者：Owner（个人文档归属其所在账号）')).toBeTruthy()
      expect(api.transferAdminDocumentOwnership).not.toHaveBeenCalled()
    } else {
      const selector = (await dialog.findByLabelText('所有者')) as HTMLSelectElement
      await waitFor(() => expect([...selector.options].map(option => option.text)).toContain('Member（#2）'))
      expect([...selector.options].map(option => option.text)).not.toContain('Outsider（#3）')
      fireEvent.change(selector, { target: { value: '2' } })
      fireEvent.click(dialog.getByRole('button', { name: '转移所有权' }))
      await waitFor(() => expect(api.transferAdminDocumentOwnership).toHaveBeenCalledWith(document.catalogId, 2))
    }
  })

  it.each(['trash', 'purged', 'missing'] as const)('hides ownership transfer for a project document in %s', async state => {
    const original = (await api.listAdminDocuments())[0]!
    const document: api.AdminDocument = { ...original, scope: { kind: 'project', id: 3, label: 'Shared' }, state }
    vi.mocked(api.listAdminDocuments).mockResolvedValue([document])
    vi.mocked(api.getAdminDocument).mockResolvedValue({ document, history: [], copies: [] })
    render(<DocumentsPage />)
    fireEvent.click(await screen.findByRole('button', { name: '查看详情' }))
    const dialog = within(await screen.findByRole('dialog', { name: '设计说明.md' }))
    expect(dialog.queryByRole('button', { name: '转移所有权' })).toBeNull()
    if (state === 'missing') expect(dialog.getByText('文件缺失')).toBeTruthy()
  })

  it('filters missing records without presenting them as permanently purged', async () => {
    const original = (await api.listAdminDocuments())[0]!
    vi.mocked(api.listAdminDocuments).mockResolvedValue([{ ...original, state: 'missing' }])
    render(<DocumentsPage />)
    await screen.findByRole('button', { name: '查看详情' })
    const state = screen.getByLabelText('状态')
    fireEvent.change(state, { target: { value: 'missing' } })
    fireEvent.click(screen.getByRole('button', { name: '应用筛选' }))
    await waitFor(() => expect(api.listAdminDocumentsPage).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'missing' })))
    const table = within(screen.getByRole('table'))
    expect(table.getByText('文件缺失')).toBeTruthy()
    expect(table.queryByText('已永久清理')).toBeNull()
  })

  it('renders document owner sources with localized labels', async () => {
    render(<DocumentsPage />)

    expect(await screen.findByText('上传')).toBeTruthy()
    expect(screen.queryByText('upload')).toBeNull()
  })

  function documentRows(count: number): api.AdminDocument[] {
    return Array.from({ length: count }, (_, index): api.AdminDocument => ({
      catalogId: `11111111-1111-4111-8111-${String(index + 2).padStart(12, '0')}`,
      scope: { kind: 'personal', label: '个人' },
      docId: `doc-${index + 2}`,
      directoryId: 'dir-1',
      name: `文档-${index + 2}.md`,
      bytes: 1024,
      mediaType: 'text/markdown',
      modifiedAt: Date.parse('2026-08-25T00:00:00Z'),
      owner: null,
      ownerSource: 'upload',
      state: 'active',
      legacy: false,
      lineageRootId: null,
    }))
  }

  it('walks forward through listing cursors and returns along the cursor history', async () => {
    vi.mocked(api.listAdminDocumentsPage)
      .mockResolvedValueOnce({ documents: documentRows(50), nextCursor: 'cursor-page-2' })
      .mockResolvedValueOnce({ documents: documentRows(20), nextCursor: undefined })
      .mockResolvedValueOnce({ documents: documentRows(50), nextCursor: 'cursor-page-2' })
    render(<DocumentsPage />)
    await screen.findByText('第 1 页')
    const directions = () => ({
      prev: screen.getByRole('button', { name: '上一页' }) as HTMLButtonElement,
      next: screen.getByRole('button', { name: '下一页' }) as HTMLButtonElement,
    })
    expect(directions().prev.disabled).toBe(true)
    expect(directions().next.disabled).toBe(false)

    fireEvent.click(directions().next)
    await screen.findByText('第 2 页')
    expect(api.listAdminDocumentsPage).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'cursor-page-2' }))
    expect(directions().prev.disabled).toBe(false)
    expect(directions().next.disabled).toBe(true)

    fireEvent.click(directions().prev)
    await screen.findByText('第 1 页')
    expect(api.listAdminDocumentsPage).toHaveBeenLastCalledWith(expect.not.objectContaining({ cursor: expect.anything() }))
    expect(directions().next.disabled).toBe(false)
  })

  it('publishes the new catalog page while metrics are unavailable and clears the warning on retry', async () => {
    vi.mocked(api.listAdminDocumentsPage)
      .mockResolvedValueOnce({ documents: documentRows(1), nextCursor: 'more' })
      .mockResolvedValueOnce({ documents: documentRows(2).slice(1) })
    render(<DocumentsPage />)
    await screen.findByText('第 1 页')
    fireEvent.click(within(screen.getByRole('table')).getByRole('checkbox'))
    vi.mocked(api.listDocumentMetrics).mockRejectedValueOnce(new Error('metrics-unavailable'))
    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    expect((await screen.findByRole('alert')).textContent).toContain('文档统计暂时不可用')
    expect(within(screen.getByRole('table')).getByText('文档-3.md')).toBeTruthy()
    expect(screen.queryByText('文档-2.md')).toBeNull()
    expect(screen.queryByRole('toolbar')).toBeNull()
    expect(screen.getByText('第 2 页')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(api.listAdminDocumentsPage).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'more' }))
  })

  it('keeps the last successful filter and page when a catalog read fails', async () => {
    vi.mocked(api.listAdminDocumentsPage)
      .mockResolvedValueOnce({ documents: documentRows(1), nextCursor: 'more' })
      .mockRejectedValueOnce(new Error('list-unavailable'))
      .mockRejectedValueOnce(new Error('filter-unavailable'))
    render(<DocumentsPage />)
    fireEvent.click(await screen.findByRole('button', { name: '下一页' }))
    expect((await screen.findByRole('alert')).textContent).toBe('list-unavailable')
    expect(screen.getByText('第 1 页')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('状态'), { target: { value: 'trash' } })
    fireEvent.click(screen.getByRole('button', { name: '应用筛选' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('filter-unavailable'))
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await screen.findByRole('table')
    expect(api.listAdminDocumentsPage).toHaveBeenLastCalledWith({ state: 'active', limit: 50 })
  })

  it('publishes the list before metrics settle and ignores a previous refresh failure', async () => {
    const stale = Promise.withResolvers<api.AdminDocumentMetrics>()
    vi.mocked(api.listDocumentMetrics).mockReturnValueOnce(stale.promise)
    render(<DocumentsPage />)
    await screen.findByRole('table')
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await screen.findByRole('table')
    expect(api.listDocumentMetrics).toHaveBeenCalledTimes(2)
    await act(async () => { stale.reject(new Error('stale response')) })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('drops a failed selection that is no longer on the refreshed page', async () => {
    const rows = documentRows(2)
    vi.mocked(api.listAdminDocumentsPage)
      .mockResolvedValueOnce({ documents: rows })
      .mockResolvedValueOnce({ documents: [] })
    vi.mocked(api.applyAdminDocumentAction).mockResolvedValueOnce({ action: 'trash', results: [
      { catalogId: rows[0]!.catalogId, ok: true }, { catalogId: rows[1]!.catalogId, ok: false },
    ] })
    render(<DocumentsPage />)
    const table = await screen.findByRole('table')
    for (const checkbox of within(table).getAllByRole('checkbox')) fireEvent.click(checkbox)
    fireEvent.click(screen.getByRole('button', { name: '移入回收站' }))
    await screen.findByText('没有匹配的文档')
    expect(screen.queryByRole('toolbar')).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe('1 条记录处理失败')
  })

  it.each([true, false])('retains only unsuccessful batch items for retry when refresh succeeds=%s', async (refreshed) => {
    const rows = documentRows(2)
    const success = rows[0]!
    const failure = rows[1]!
    vi.mocked(api.listAdminDocumentsPage).mockResolvedValueOnce({ documents: rows })
    if (refreshed) vi.mocked(api.listAdminDocumentsPage).mockResolvedValueOnce({ documents: [failure] })
    else vi.mocked(api.listAdminDocumentsPage).mockRejectedValueOnce(new Error('list-unavailable'))
    vi.mocked(api.applyAdminDocumentAction).mockResolvedValueOnce({ action: 'trash', results: [
      { catalogId: success.catalogId, ok: true }, { catalogId: failure.catalogId, ok: false },
    ] }).mockResolvedValueOnce({ action: 'trash', results: [{ catalogId: failure.catalogId, ok: false }] })
    render(<DocumentsPage />)
    const table = await screen.findByRole('table')
    for (const checkbox of within(table).getAllByRole('checkbox')) fireEvent.click(checkbox)
    const trash = () => fireEvent.click(screen.getByRole('button', { name: '移入回收站' }))
    trash()
    const messages = () => screen.getAllByRole('alert').map(alert => alert.textContent)
    await waitFor(() => expect(messages()).toContain('1 条记录处理失败'))
    expect(api.listAdminDocumentsPage).toHaveBeenCalledTimes(2)
    if (!refreshed) await waitFor(() => expect(messages()).toContain('list-unavailable'))
    await screen.findByText('已选 1 条')
    expect(screen.queryByText(success.name)).toBeNull()
    expect(within(screen.getByRole('table')).getByRole('checkbox')).toHaveProperty('checked', true)
    trash()
    expect(api.applyAdminDocumentAction).toHaveBeenLastCalledWith('trash', [failure.catalogId])
  })
})
