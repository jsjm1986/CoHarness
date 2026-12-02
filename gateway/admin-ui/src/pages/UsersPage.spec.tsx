import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api.ts'
import { runtimeFixture } from '../components/runtime-fixture.ts'
import { MemoryRouter } from 'react-router-dom'
import { UsersPage } from './UsersPage.tsx'

vi.mock('../api.ts', async importOriginal => ({
  ...await importOriginal<typeof api>(),
  listUsers: vi.fn(),
  createUser: vi.fn(),
  deleteUser: vi.fn(),
  patchUser: vi.fn(),
  resetPassword: vi.fn(),
  controlInstance: vi.fn(),
}))

const alice = {
  id: 1,
  username: 'alice',
  displayName: 'Alice',
  role: 'user' as const,
  status: 'active' as const,
  homePath: '/home/alice',
  mustChangePassword: false,
  autoReviewEligible: false,
  port: 9101,
  instanceState: 'stopped',
}

describe('UsersPage', () => {
  it('keeps an edit failure inside the dialog and retains the submitted fields', async () => {
    vi.mocked(api.patchUser).mockRejectedValueOnce(new Error('save-unavailable'))
    const user = userEvent.setup()
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    await screen.findAllByText('@alice · ID 1')
    await user.click(screen.getByRole('button', { name: '编辑用户' }))
    const dialog = within(screen.getByRole('dialog', { name: '编辑 alice' }))
    await user.clear(dialog.getByLabelText('显示名'))
    await user.type(dialog.getByLabelText('显示名'), 'Renamed')
    await user.click(dialog.getByRole('button', { name: '保存更改' }))
    expect((await dialog.findByRole('alert')).textContent).toBe('save-unavailable')
    expect((dialog.getByLabelText('显示名') as HTMLInputElement).value).toBe('Renamed')
    expect(api.patchUser).toHaveBeenCalledExactlyOnceWith(1, { displayName: 'Renamed' })
    expect(api.listUsers).toHaveBeenCalledOnce()
  })

  it('keeps a failed deletion visible in its confirmation and retains the account', async () => {
    vi.mocked(api.deleteUser).mockRejectedValueOnce(new Error('delete-unavailable'))
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    await screen.findAllByText('@alice · ID 1')
    await userEvent.click(screen.getByRole('button', { name: '删除用户' }))
    const dialog = within(screen.getByRole('dialog', { name: '删除用户' }))
    await userEvent.click(dialog.getByRole('button', { name: '确认删除' }))
    expect((await dialog.findByRole('alert')).textContent).toBe('delete-unavailable')
    expect(screen.getAllByText('@alice · ID 1')).toHaveLength(2)
    expect(api.deleteUser).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('does not present a failed initial request as an empty account list', async () => {
    vi.mocked(api.listUsers).mockRejectedValueOnce(new Error('list-unavailable'))
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    expect((await screen.findByRole('alert')).textContent).toBe('list-unavailable')
    expect(screen.queryByText('还没有用户')).toBeNull()
    expect(screen.queryByText('0 位用户')).toBeNull()
    expect(api.listUsers).toHaveBeenCalledOnce()
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.listUsers).mockResolvedValue([alice])
    vi.mocked(api.patchUser).mockResolvedValue(undefined)
    vi.mocked(api.deleteUser).mockResolvedValue(undefined)
    vi.mocked(api.createUser).mockResolvedValue(alice)
  })

  it('confirms account disabling in an accessible dialog before patching', async () => {
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    expect(await screen.findAllByText('@alice · ID 1')).toHaveLength(2)
    await userEvent.click(screen.getByRole('button', { name: '禁用用户' }))
    expect(screen.getByRole('heading', { name: '禁用用户' })).toBeTruthy()
    expect(api.patchUser).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: '确认禁用' }))
    expect(api.patchUser).toHaveBeenCalledWith(1, { status: 'disabled' })
  })

  it('creates a user through the dialog form', async () => {
    const user = userEvent.setup()
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    await screen.findAllByText('@alice · ID 1')
    await user.click(within(screen.getByRole('banner')).getByRole('button', { name: '新建用户' }))
    const dialog = within(screen.getByRole('dialog', { name: '新建用户' }))
    await user.type(dialog.getByLabelText(/^用户名/), 'bob')
    await user.type(dialog.getByLabelText('显示名'), 'Bob')
    await user.type(dialog.getByLabelText('初始密码'), 'secret-pass')
    await user.selectOptions(dialog.getByLabelText('角色'), 'admin')
    await user.click(dialog.getByRole('button', { name: '创建用户' }))
    expect(api.createUser).toHaveBeenCalledWith({
      username: 'bob',
      password: 'secret-pass',
      displayName: 'Bob',
      role: 'admin',
    })
  })

  it('localizes the ready instance state returned by the gateway', async () => {
    vi.mocked(api.listUsers).mockResolvedValue([{ ...alice, instanceState: 'ready' }])
    render(<MemoryRouter><UsersPage /></MemoryRouter>)

    expect(await screen.findAllByText('运行中')).toHaveLength(2)
    expect(screen.queryAllByText('ready')).toHaveLength(0)
  })

  it.each([['stop', '停止实例'], ['restart', '重启实例']] as const)('submits %s for the single assignment displayed on this computer', async (action, label) => {
    const runtime = runtimeFixture('user', alice.id)
    const instanceRuntime = { id: runtime.id, node: { id: runtime.node.id }, generation: runtime.generation }
    vi.mocked(api.listUsers).mockResolvedValue([{ ...alice, instanceState: 'ready', runtimeCount: 1, instanceRuntime }])
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    await userEvent.click((await screen.findAllByRole('button', { name: label }))[0]!)
    expect(api.controlInstance).toHaveBeenCalledWith(alice.id, action, instanceRuntime)
  })

  it('refreshes the personal assignment after a stale click without resending it', async () => {
    const runtime = runtimeFixture('user', alice.id)
    const user = { ...alice, instanceState: 'ready', runtimeCount: 1, instanceRuntime: runtime }
    vi.mocked(api.listUsers).mockResolvedValueOnce([user]).mockResolvedValue([{ ...user, instanceState: 'stopped' }])
    vi.mocked(api.controlInstance).mockRejectedValueOnce(new api.AdminRequestError(409, 'changed', 'INSTANCE_GENERATION_CHANGED'))
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    await userEvent.click((await screen.findAllByRole('button', { name: '重启实例' }))[0]!)
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Runtime 的归属或代次已变化，本次操作已取消。请核对列表后再操作。')
    expect(screen.getAllByRole('button', { name: '重启实例' })[0]).toHaveProperty('disabled', true)
    expect(api.controlInstance).toHaveBeenCalledTimes(1)
  })

  it.each([0, 1])('holds destructive controls without a concrete assignment when the computer reports %s', async count => {
    vi.mocked(api.listUsers).mockResolvedValue([{ ...alice, runtimeCount: count, instanceState: 'ready' }])
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    expect((await screen.findAllByRole('button', { name: '停止实例' }))[0]).toHaveProperty('disabled', true)
    expect(screen.getAllByRole('button', { name: '重启实例' })[0]).toHaveProperty('disabled', true)
  })

  it('enables restart only while the instance is ready', async () => {
    vi.mocked(api.listUsers).mockResolvedValue([{ ...alice, instanceState: 'ready' }])
    const { unmount } = render(<MemoryRouter><UsersPage /></MemoryRouter>)
    await screen.findAllByText('运行中')
    const restart = screen.getAllByRole('button', { name: '重启实例' })[0]! as HTMLButtonElement
    const start = screen.getAllByRole('button', { name: '启动实例' })[0]! as HTMLButtonElement
    expect(restart.disabled).toBe(false)
    expect(start.disabled).toBe(true)
    await userEvent.click(restart)
    await waitFor(() => expect(api.controlInstance).toHaveBeenCalledWith(1, 'restart'))
    unmount()

    vi.mocked(api.listUsers).mockResolvedValue([alice])
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    await screen.findAllByText('已停止')
    expect((screen.getAllByRole('button', { name: '重启实例' })[0]! as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getAllByRole('button', { name: '启动实例' })[0]! as HTMLButtonElement).disabled).toBe(false)
  })

  it('blocks start for a disabled account while stop stays available', async () => {
    vi.mocked(api.listUsers).mockResolvedValue([{ ...alice, status: 'disabled', instanceState: 'ready' }])
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    await screen.findAllByText('运行中')
    const start = screen.getAllByRole('button', { name: '启动实例' })[0]! as HTMLButtonElement
    const stop = screen.getAllByRole('button', { name: '停止实例' })[0]! as HTMLButtonElement
    expect(start.disabled).toBe(true)
    expect(stop.disabled).toBe(false)
    await userEvent.click(start)
    await userEvent.click(stop)
    await waitFor(() => expect(api.controlInstance).toHaveBeenCalledWith(1, 'stop'))
  })

  it('shows Auto eligibility in both layouts and edits it without selecting a preset', async () => {
    const user = userEvent.setup()
    vi.mocked(api.patchUser).mockImplementation(async (_id, patch) => {
      vi.mocked(api.listUsers).mockResolvedValue([{ ...alice, autoReviewEligible: patch.autoReviewEligible ?? false }])
    })
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    expect(await screen.findAllByText('未授予')).toHaveLength(2)
    await user.click(screen.getByRole('button', { name: '编辑用户' }))
    const dialog = within(screen.getByRole('dialog', { name: '编辑 alice' }))
    const eligibility = dialog.getByRole('checkbox', { name: '允许选择 Auto 审查' }) as HTMLInputElement
    expect(eligibility.checked).toBe(false)
    expect(dialog.getByText(/不会改变已有会话或新会话的默认权限/)).toBeTruthy()
    await user.click(eligibility)
    await user.click(dialog.getByRole('button', { name: '保存更改' }))
    expect(api.patchUser).toHaveBeenLastCalledWith(1, { autoReviewEligible: true })
    expect(await screen.findAllByText('已授予')).toHaveLength(2)
    await user.click(screen.getByRole('button', { name: '编辑用户' }))
    const reopened = within(screen.getByRole('dialog', { name: '编辑 alice' }))
    expect((reopened.getByRole('checkbox', { name: '允许选择 Auto 审查' }) as HTMLInputElement).checked).toBe(true)
    await user.click(reopened.getByRole('checkbox', { name: '允许选择 Auto 审查' }))
    await user.click(reopened.getByRole('button', { name: '保存更改' }))
    expect(api.patchUser).toHaveBeenLastCalledWith(1, { autoReviewEligible: false })
    expect(await screen.findAllByText('未授予')).toHaveLength(2)
  })

  it('changes a name and role without rewriting an unchanged Auto grant', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listUsers).mockResolvedValue([{ ...alice, autoReviewEligible: true }])
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    await screen.findAllByText('已授予')
    await user.click(screen.getByRole('button', { name: '编辑用户' }))
    const dialog = within(screen.getByRole('dialog', { name: '编辑 alice' }))
    await user.clear(dialog.getByLabelText('显示名'))
    await user.type(dialog.getByLabelText('显示名'), 'Renamed')
    await user.selectOptions(dialog.getByLabelText('角色'), 'admin')
    await user.click(dialog.getByRole('button', { name: '保存更改' }))
    expect(api.patchUser).toHaveBeenCalledWith(1, { displayName: 'Renamed', role: 'admin' })
  })

  it('renders in English when the persisted language selects it', async () => {
    const storage = new Map<string, string>([['coharness-admin-language', 'en']])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) },
    })
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    expect(await screen.findAllByText('Stopped')).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Edit user' })).not.toHaveLength(0)
    expect(screen.getAllByRole('button', { name: 'Disable user' })).not.toHaveLength(0)
    expect(screen.getAllByRole('button', { name: 'Start instance' })).not.toHaveLength(0)
    vi.unstubAllGlobals()
  })

  it('confirms user deletion and removes the account from the list', async () => {
    vi.mocked(api.deleteUser).mockImplementation(async () => {
      vi.mocked(api.listUsers).mockResolvedValue([])
    })
    render(<MemoryRouter><UsersPage /></MemoryRouter>)
    expect(await screen.findAllByText('@alice · ID 1')).toHaveLength(2)
    await userEvent.click(screen.getByRole('button', { name: '删除用户' }))
    expect(screen.getByRole('heading', { name: '删除用户' })).toBeTruthy()
    expect(api.deleteUser).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: '确认删除' }))
    expect(api.deleteUser).toHaveBeenCalledWith(1)
    await waitFor(() => expect(screen.queryAllByText('@alice · ID 1')).toHaveLength(0))
  })
})
