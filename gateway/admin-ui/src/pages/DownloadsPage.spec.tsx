import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { downloadHistory, setVisitorAccess, visitorDirectory } from '../api.ts'
import { setAdminLanguage } from '../language.ts'
import { DownloadsPage } from './DownloadsPage.tsx'
import { ExternalUsersPage } from './ExternalUsersPage.tsx'

vi.mock('../api.ts', async (load) => ({
  ...await load<typeof import('../api.ts')>(), downloadHistory: vi.fn(), visitorDirectory: vi.fn(), setVisitorAccess: vi.fn(),
}))

afterEach(() => { cleanup(); vi.clearAllMocks() })

const time = '2026-12-28T15:00:00Z'

it('separates sent files from denied requests and searches by visitor', async () => {
  const item = {
    id: '9', requestedAt: time, finishedAt: time, kind: 'external', username: 'Lin_demo', viewerId: 'v1',
    source: 'artifact', resource: 'report.csv', nodeId: 'node', runtimeId: 'runtime', scope: null, sessionId: null,
    shareId: 'file-link', revision: 2, revisionAt: 'requested', ip: '127.0.0.1', status: 'sent', httpStatus: 200,
  } as const
  vi.mocked(downloadHistory).mockImplementation(async query => ({
    items: query.get('q') === 'Lin' ? [{ ...item, status: 'denied', httpStatus: 403 }] : [{ ...item, scope: 'personal', revisionAt: 'sent' }], more: false,
  }))
  render(<DownloadsPage />)
  expect(within(await screen.findByRole('table')).getByText('已发送')).toBeTruthy()
  expect(screen.getByText('report.csv · v2（发送时版本）')).toBeTruthy()
  await userEvent.type(screen.getByRole('searchbox'), 'Lin')
  expect(within(await screen.findByRole('table')).getByText('已拒绝')).toBeTruthy()
  expect(screen.getByText('403')).toBeTruthy()
  expect(within(screen.getByRole('table')).queryByText('已发送')).toBeNull()
  expect(screen.getByText(/report.csv · v2/)).toBeTruthy()
  expect(screen.getByText('report.csv · v2（申请时版本）')).toBeTruthy()
})

it('labels older sent records, pending requests and confirmed revisions in English', async () => {
  const item = {
    id: '1', requestedAt: time, finishedAt: time, kind: 'internal', username: 'Lee', viewerId: '1',
    source: 'artifact', resource: 'report.csv', nodeId: 'node', runtimeId: 'runtime', scope: null, sessionId: null,
    shareId: 'link', revision: 1, revisionAt: 'requested', ip: null, status: 'sent', httpStatus: 200,
  } as const
  vi.mocked(downloadHistory).mockResolvedValue({ items: [
    { ...item, id: '4', resource: 'export.zip', source: 'session', revision: null, revisionAt: null },
    { ...item, id: '3', revision: 3, revisionAt: 'sent', scope: 'project:4' },
    { ...item, id: '2', revision: 2, status: 'started', finishedAt: null, httpStatus: null },
    item,
  ], more: false })
  setAdminLanguage('en')
  try {
    render(<DownloadsPage />)
    const table = within(await screen.findByRole('table'))
    expect(table.getByText('export.zip')).toBeTruthy()
    expect(table.getByText('report.csv · v3 (Sent version)')).toBeTruthy()
    expect(table.getByText('report.csv · v2 (Version at request)')).toBeTruthy()
    expect(table.getByText('report.csv · v1 (Version at request)')).toBeTruthy()
  } finally {
    setAdminLanguage('zh')
  }
})

it('requires a separate confirmation to disable a registered visitor', async () => {
  const user = { id: 'v1', username: 'Lin_demo', createdAt: time, disabledAt: null, visits: 1, lastVisit: time }
  vi.mocked(visitorDirectory).mockResolvedValue({ users: [user], visits: [], more: false })
  vi.mocked(setVisitorAccess).mockResolvedValue({ id: user.id })
  render(<ExternalUsersPage />)
  await userEvent.click(await screen.findByRole('button', { name: '停用' }))
  expect(setVisitorAccess).not.toHaveBeenCalled()
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '停用' }))
  expect(setVisitorAccess).toHaveBeenCalledWith(user.id, false)
})
