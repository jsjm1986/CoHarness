/** Maintenance-space management page: overview rendering and grant lifecycle. */
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api.ts'
import { MemoryRouter } from 'react-router-dom'
import { StewardPage } from './StewardPage.tsx'

vi.mock('../api.ts', () => ({
  getStewardOverview: vi.fn<typeof api.getStewardOverview>(),
  setStewardPolicy: vi.fn<typeof api.setStewardPolicy>(),
  approveRescueAction: vi.fn<typeof api.approveRescueAction>(),
}))

const admin = {
  userId: 1, username: 'root', displayName: 'Root', role: 'admin' as const,
  userStatus: 'active', membershipStatus: 'active',
  grantable: true, qualified: true, effective: true, revision: '3',
}
const plainAdmin = {
  userId: 2, username: 'ops', displayName: 'Ops', role: 'admin' as const,
  userStatus: 'active', membershipStatus: 'active',
  grantable: true, qualified: false, effective: false, revision: '0',
}
const staleMember = {
  userId: 3, username: 'wujie', displayName: 'Wujie', role: 'member' as const,
  userStatus: 'active', membershipStatus: 'active',
  grantable: false, qualified: true, effective: false, revision: '2',
}
const member = {
  userId: 4, username: 'longge', displayName: 'Longge', role: 'member' as const,
  userStatus: 'active', membershipStatus: 'active',
  grantable: false, qualified: false, effective: false, revision: '0',
}

const overview: api.StewardOverview = {
  enabled: true,
  space: { id: 26, name: '维护中枢', path: '/srv/harness-steward/workspace', entryConfigured: true },
  members: [admin, plainAdmin, staleMember, member],
}
const rescue: api.StewardRescueEntry = {
  name: 'Computer', nodeId: '00000000-0000-4000-8000-000000000001' as api.StewardRescueEntry['nodeId'],
  publicUrl: 'https://maintenance.example.test/',
}

describe('StewardPage', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.getStewardOverview).mockResolvedValue(overview)
    vi.mocked(api.setStewardPolicy).mockResolvedValue({ kind: 'user', id: 2, enabled: true, revision: '1' })
  })

  it('renders the space state and every member qualification tier', async () => {
    render(<MemoryRouter><StewardPage /></MemoryRouter>)
    expect(await screen.findByText('维护中枢')).toBeTruthy()
    expect(screen.getByText('/srv/harness-steward/workspace')).toBeTruthy()
    expect(screen.getByText('已配置，需单独登录')).toBeTruthy()
    expect(screen.queryByText('查看密钥')).toBeNull()
    expect(screen.getByText('在线运维需要活跃的组织管理员身份和这台电脑的使用权限。')).toBeTruthy()
    expect(screen.getByText('4 名成员 · 1 名具备在线权限')).toBeTruthy()
    const table = within(screen.getByRole('table'))
    expect(table.getByText('已授权')).toBeTruthy()
    expect(table.getByText('授权失效')).toBeTruthy()
    expect(table.getAllByText('未授权')).toHaveLength(2)
    expect(table.getByText('需先提升为管理员')).toBeTruthy()
    expect(table.getByRole('button', { name: '清除失效授权' })).toBeTruthy()
  })

  it('keeps offline addresses available when a computer accepts only local key management', async () => {
    vi.mocked(api.getStewardOverview).mockResolvedValue({ ...overview, rescue })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ configured: true })))
    render(<MemoryRouter><StewardPage /></MemoryRouter>)
    await screen.findByText('仅本机管理')
    expect(screen.getByRole('link', { name: '独立入口' }).getAttribute('href')).toBe(rescue.publicUrl)
    expect(screen.getByRole('button', { name: '查看密钥' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: '重新生成' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: '下载离线目录' }).hasAttribute('disabled')).toBe(false)
  })

  it('asks for confirmation before replacing a key and sends only the signed approval to the computer', async () => {
    const user = userEvent.setup()
    const key = 'x'.repeat(43)
    vi.mocked(api.getStewardOverview).mockResolvedValue({ ...overview, rescue })
    vi.mocked(api.approveRescueAction).mockResolvedValueOnce({ approval: 'signed-action' })
    const request = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ configured: true, challenge: 'nonce' })))
    vi.stubGlobal('fetch', request)
    render(<MemoryRouter><StewardPage /></MemoryRouter>)
    await screen.findByText('密钥已设置')
    await user.click(screen.getByRole('button', { name: '重新生成' }))
    const confirm = screen.getByRole('button', { name: '确认重新生成' })
    await user.type(screen.getByLabelText('当前主站密码'), 'fixture')
    expect(confirm.hasAttribute('disabled')).toBe(true)
    await user.click(within(screen.getByRole('dialog')).getByRole('checkbox'))
    request.mockResolvedValueOnce(Response.json({ key }))
    await user.click(confirm)
    await screen.findByText(key)
    expect(api.approveRescueAction).toHaveBeenCalledWith(
      { nodeId: rescue.nodeId, action: 'rotate', password: 'fixture', challenge: 'nonce', confirm: true }, expect.anything())
    expect(request).toHaveBeenLastCalledWith(new URL('rescue/credentials', rescue.publicUrl), expect.objectContaining({
      method: 'POST', credentials: 'omit', redirect: 'error', body: 'signed-action',
    }))
    await user.click(screen.getByRole('button', { name: '隐藏并关闭' }))
    expect(screen.queryByText(key)).toBeNull()
  })

  it('grants an eligible administrator after confirmation', async () => {
    const user = userEvent.setup()
    render(<MemoryRouter><StewardPage /></MemoryRouter>)
    await screen.findByText('4 名成员 · 1 名具备在线权限')
    const checkbox = within(screen.getByRole('table')).getByRole('checkbox', { name: '授予 Ops' })
    await user.click(checkbox)
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText(/授予 Ops 在线运维权限/)).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: '授予' }))
    expect(api.setStewardPolicy).toHaveBeenCalledWith({ kind: 'user', id: 2, enabled: true, revision: '0' })
    expect(await screen.findByText('已授予 ops 在线运维权限。')).toBeTruthy()
  })

  it('clears a stale member grant through the revoke dialog', async () => {
    const user = userEvent.setup()
    render(<MemoryRouter><StewardPage /></MemoryRouter>)
    await screen.findByText('4 名成员 · 1 名具备在线权限')
    await user.click(within(screen.getByRole('table')).getByRole('button', { name: '清除失效授权' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: '撤销' }))
    expect(api.setStewardPolicy).toHaveBeenCalledWith({ kind: 'user', id: 3, enabled: false, revision: '2' })
  })

  it('withdraws the previous revision when a saved grant cannot be reread', async () => {
    vi.mocked(api.getStewardOverview).mockResolvedValueOnce(overview)
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue({ ...overview, members: [{ ...plainAdmin, qualified: true, effective: true, revision: '1' }] })
    const user = userEvent.setup()
    render(<MemoryRouter><StewardPage /></MemoryRouter>)
    const table = within(await screen.findByRole('table'))
    await user.click(table.getByRole('checkbox', { name: '授予 Ops' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '授予' }))
    expect((await screen.findByRole('alert')).textContent).toContain('授权变更已保存')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('checkbox', { name: '授予 Ops' })).toBeNull()
    expect(screen.queryByText('暂无成员')).toBeNull()
    expect(screen.queryByText('已授予 ops 在线运维权限。')).toBeNull()
    await user.click(screen.getByRole('button', { name: '刷新' }))
    const current = within(await screen.findByRole('table'))
    expect(api.setStewardPolicy).toHaveBeenCalledTimes(1)
    await user.click(current.getByRole('checkbox', { name: '撤销 Ops 的授权' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '撤销' }))
    expect(api.setStewardPolicy).toHaveBeenLastCalledWith({ kind: 'user', id: 2, enabled: false, revision: '1' })
  })

  it('shows the rejected reason when the write fails', async () => {
    vi.mocked(api.setStewardPolicy).mockRejectedValue(new Error('steward qualification requires an active organization administrator'))
    const user = userEvent.setup()
    render(<MemoryRouter><StewardPage /></MemoryRouter>)
    await screen.findByText('4 名成员 · 1 名具备在线权限')
    await user.click(within(screen.getByRole('table')).getByRole('checkbox', { name: '授予 Ops' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '授予' }))
    expect(await screen.findByText(/steward qualification requires an active organization administrator/)).toBeTruthy()
  })

  it('reports a disabled space without a member-table crash', async () => {
    vi.mocked(api.getStewardOverview).mockResolvedValue({ enabled: false, space: null, members: [] })
    render(<MemoryRouter><StewardPage /></MemoryRouter>)
    expect(await screen.findByText(/维护空间未启用/)).toBeTruthy()
    expect(screen.getByText('未启用')).toBeTruthy()
    expect(screen.getByText('暂无成员')).toBeTruthy()
  })

  it('surfaces an overview load failure', async () => {
    vi.mocked(api.getStewardOverview).mockRejectedValue(new Error('network unreachable'))
    const view = render(<MemoryRouter><StewardPage /></MemoryRouter>)
    expect((await screen.findByRole('alert')).textContent).toBe('network unreachable')
    expect(view.container.querySelector('dialog[open]')).toBeNull()
  })
})
