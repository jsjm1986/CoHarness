import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as api from '../api.ts'
import { ProjectDetailPage } from './ProjectDetailPage.tsx'
import { UserDetailPage } from './UserDetailPage.tsx'

vi.mock('../api.ts')
vi.mock('../components/UserComputerPermissions.tsx', () => ({ UserComputerPermissions: () => null }))
vi.mock('../components/UserRuntimePanel.tsx', () => ({ UserRuntimePanel: () => null }))
vi.mock('../components/UserQualificationCard.tsx', () => ({ UserQualificationCard: () => null }))
vi.mock('../components/MemoryPermissions.tsx', () => ({ MemoryPermissions: () => null }))

const user: api.AdminUser = {
  id: 1, username: 'alice', displayName: 'Alice', role: 'user', status: 'active', homePath: '/demo/alice',
  mustChangePassword: false, autoReviewEligible: false, port: null, instanceState: 'stopped',
}
const project = { id: 7, name: 'Shared', path: '/demo/shared', memberCount: 1 }
const access = { effective: { version: 1, defaultAllowed: false, models: [] }, overrides: [] }
const usage = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
  estimatedCostMicros: 0, companyCostMicros: 0, calls: 0, missingUsageCalls: 0,
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', vi.fn())
  vi.mocked(api.listUsers).mockResolvedValue([user])
  vi.mocked(api.getUser).mockResolvedValue(user)
  vi.mocked(api.getUserComputerProfile).mockResolvedValue(user)
  vi.mocked(api.getUserQuota).mockResolvedValue({
    tokenMode: 'inherit', tokenLimit: null, companyCostMode: 'inherit', companyCostMicrosLimit: null,
  })
  vi.mocked(api.listProjects).mockResolvedValue([project])
  vi.mocked(api.listModels).mockResolvedValue([])
  vi.mocked(api.listModelProviders).mockResolvedValue([])
  vi.mocked(api.getModelAccess).mockResolvedValue(access)
  vi.mocked(api.getProjectModelAccess).mockResolvedValue({ ...access, projectDefaultAllowed: false })
  vi.mocked(api.getProjectUsage).mockResolvedValue({
    ...usage, month: '2026-08', tokenLimit: null, companyCostMicrosLimit: null, alerts: [],
  })
  vi.mocked(api.listUsageContributors).mockResolvedValue({
    month: '2026-08', timeZone: 'UTC', rows: [], unattributed: usage,
  })
  vi.mocked(api.setMember).mockRejectedValue(new Error('应用暂时中断'))
  vi.mocked(api.removeMember).mockRejectedValue(new Error('应用暂时中断'))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

type Page = 'project' | 'user'

async function open(page: Page, initial: api.GrantMode | null = 'ro') {
  function roster(mode: api.GrantMode | null) {
    const members = mode === null ? [] : [{ userId: user.id, username: user.username, mode }]
    vi.mocked(api.getProject).mockResolvedValue({ ...project, members, memberCount: members.length })
    vi.mocked(api.listUserMemberships).mockResolvedValue({
      memberships: mode === null ? [] : [{ projectId: project.id, name: project.name, path: project.path, mode }],
    })
  }
  roster(initial)
  render(
    <MemoryRouter initialEntries={[page === 'project' ? '/7' : '/1']}>
      <Routes><Route path="/:id" element={page === 'project' ? <ProjectDetailPage /> : <UserDetailPage />} /></Routes>
    </MemoryRouter>,
  )
  if (page === 'project') await screen.findAllByLabelText('alice 目录权限')
  else await screen.findByLabelText('要加入的项目')
  return roster
}

function changeMode(page: Page) {
  if (page === 'project') fireEvent.click(screen.getAllByRole('button', { name: '读写' })[0]!)
  else fireEvent.change(screen.getAllByLabelText('Shared 目录权限')[0]!, { target: { value: 'rw' } })
}

async function remove(page: Page) {
  const fromProject = page === 'project'
  fireEvent.click(screen.getAllByRole('button', { name: fromProject ? '无权限' : '移出 Shared' })[0]!)
  fireEvent.click(await screen.findByRole('button', { name: fromProject ? '确认移除' : '确认移出' }))
}

it.each(['project', 'user'] as const)('shows the persisted mode and the unconfirmed application on the %s page', async page => {
  const roster = await open(page)
  roster('rw')
  changeMode(page)
  const warning = await screen.findByRole('alert')
  expect(warning.textContent).toContain('应用暂时中断')
  expect(api.setMember).toHaveBeenCalledTimes(1)
  if (page === 'project') {
    expect(screen.getAllByRole('button', { name: '读写' })[0]?.getAttribute('aria-pressed')).toBe('true')
  } else {
    expect((screen.getAllByLabelText('Shared 目录权限')[0] as HTMLSelectElement).value).toBe('rw')
  }
  expect(warning.textContent).toContain('成员名单已更新')
})

it.each(['project', 'user'] as const)('closes a confirmed removal and keeps the application error on the %s page', async page => {
  const roster = await open(page)
  roster(null)
  await remove(page)
  const warning = await screen.findByRole('alert')
  expect(warning.textContent).toContain('应用暂时中断')
  expect(api.removeMember).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('dialog')).toBeNull()
  if (page === 'project') {
    expect(screen.getAllByRole('button', { name: '无权限' })[0]?.getAttribute('aria-pressed')).toBe('true')
  } else {
    expect(screen.queryAllByLabelText('Shared 目录权限')).toHaveLength(0)
  }
  expect(warning.textContent).toContain('成员名单已更新')
})

it.each(['project', 'user'] as const)('keeps an unconfirmed removal open on the %s page', async page => {
  await open(page)
  await remove(page)
  expect((await screen.findByRole('alert')).textContent).toBe('应用暂时中断')
  expect(screen.queryByRole('dialog')).not.toBeNull()
})

it.each(['project', 'user'] as const)('retains both failures when the %s roster cannot be refreshed', async page => {
  await open(page)
  const error = new Error('成员回读暂不可用')
  vi.mocked(api.getProject).mockRejectedValue(error)
  vi.mocked(api.listUserMemberships).mockRejectedValue(error)
  changeMode(page)
  const warning = await screen.findByRole('alert')
  expect(warning.textContent).toContain('应用暂时中断')
  expect(warning.textContent).toContain('成员回读暂不可用')
  expect(api.setMember).toHaveBeenCalledTimes(1)
})

it('clears a confirmed addition while keeping the application warning visible', async () => {
  const roster = await open('user', null)
  roster('rw')
  const picker = screen.getByLabelText('要加入的项目') as HTMLSelectElement
  fireEvent.change(picker, { target: { value: '7' } })
  fireEvent.click(screen.getByRole('button', { name: '加入项目' }))
  const warning = await screen.findByRole('alert')
  expect(warning.textContent).toContain('应用暂时中断')
  expect(api.setMember).toHaveBeenCalledTimes(1)
  expect(screen.queryAllByLabelText('Shared 目录权限').length).toBeGreaterThan(0)
  expect(picker.value).toBe('')
  expect(warning.textContent).toContain('成员名单已更新')
})

it('keeps a refresh failure visible after a successful member update', async () => {
  await open('user')
  vi.mocked(api.setMember).mockResolvedValueOnce(undefined)
  vi.mocked(api.listUserMemberships).mockRejectedValue(new Error('成员回读暂不可用'))
  changeMode('user')
  expect((await screen.findByRole('alert')).textContent).toContain('成员回读暂不可用')
  expect(api.setMember).toHaveBeenCalledTimes(1)
})
