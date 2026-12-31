import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api.ts'
import { SessionSharesPage } from './SessionSharesPage.tsx'

vi.mock('../api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.ts')>()
  return {
    ...actual,
    listAdminSessionShares: vi.fn(),
    updateAdminSessionSharePolicy: vi.fn(),
    revokeAdminSessionShare: vi.fn(),
  }
})

const samplePolicy: api.AdminSessionSharePolicy = {
  enabled: true,
  allowDownloads: true,
  allowGuestLinks: true,
  allowPersonalShares: true,
  allowRwShares: true,
  maxTtlSeconds: 86_400,
  defaultTtlSeconds: 3_600,
}

const sampleShare: api.AdminSessionShareItem = {
  id: '11111111-1111-4111-8111-111111111111',
  runtimeId: '22222222-2222-4222-8222-222222222222',
  runtimeKind: 'project',
  nodeId: '33333333-3333-4333-8333-333333333333',
  nodeName: 'mac-mini',
  projectId: 9,
  projectName: '支付重构',
  sessionId: 'sess-alpha',
  sessionTitle: '线上发布检查',
  sharerUserId: 7,
  sharerUsername: 'lin',
  sharerDisplayName: '林工',
  audience: 'guest',
  mode: 'rw',
  tokenPrefix: 'dshs_abc1234',
  hasPasscode: true,
  label: '外部联调',
  expiresAt: '2026-12-23T12:00:00.000Z',
  createdAt: '2026-12-23T08:00:00.000Z',
  accessCount: 3,
  lastAccessorLabel: '访客 A',
  active: true,
}

describe('SessionSharesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.listAdminSessionShares).mockResolvedValue({
      policy: samplePolicy,
      items: [sampleShare],
    })
    vi.mocked(api.updateAdminSessionSharePolicy).mockResolvedValue({
      policy: { ...samplePolicy, allowRwShares: false },
    })
    vi.mocked(api.revokeAdminSessionShare).mockResolvedValue({
      share: { ...sampleShare, active: false, revokedAt: '2026-12-23T09:00:00.000Z', revokeReason: 'admin' },
    })
  })

  afterEach(() => { cleanup() })

  it('asks the operator to refresh when an earlier administrator changed the policy', async () => {
    vi.mocked(api.updateAdminSessionSharePolicy).mockRejectedValueOnce(new api.AdminRequestError(409, 'conflict'))
    render(<SessionSharesPage />)
    await screen.findByText('线上发布检查')
    await userEvent.click(screen.getByRole('button', { name: '保存策略' }))
    expect(await screen.findByText(/其他管理员已修改分享策略/)).toBeTruthy()
  })

  it('loads organization share policy and active grants, saves policy updates, and force-revokes grants', async () => {
    render(<SessionSharesPage />)
    expect(await screen.findByText('线上发布检查')).toBeTruthy()
    expect(screen.getByText(/林工/)).toBeTruthy()

    await userEvent.click(screen.getByRole('checkbox', { name: /允许文件下载/ }))
    await userEvent.click(screen.getByRole('checkbox', { name: /允许对话协作/ }))
    await userEvent.click(screen.getByRole('button', { name: '保存策略' }))
    expect(api.updateAdminSessionSharePolicy).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true,
      expectedUpdatedAt: null,
      allowDownloads: false,
      allowRwShares: false,
    }))
    expect(await screen.findByRole('status')).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: '强制撤销' }))
    const dialog = screen.getByRole('dialog')
    await userEvent.click(within(dialog).getByRole('button', { name: '确认强制撤销' }))
    expect(api.revokeAdminSessionShare).toHaveBeenCalledWith(sampleShare.id)
  })

  it('distinguishes conversation entries from file visits and shows each link’s update status', async () => {
    const file: api.AdminArtifactShare = {
      id: 'report', filename: 'report.html', revision: 3, publisher: 'lin', recipient: null, audience: 'guest',
      protected: false, downloadable: false, expiresAt: sampleShare.expiresAt, accessCount: 6,
      revokedAt: null, active: true, following: true, syncIssue: null,
    }
    vi.mocked(api.listAdminSessionShares).mockResolvedValue({
      policy: samplePolicy, items: [sampleShare],
      artifacts: [file, { ...file, id: 'approved', following: false }, { ...file, id: 'offline', syncIssue: 'retry' },
        { ...file, id: 'removed', following: false, syncIssue: 'missing' }],
    })
    render(<SessionSharesPage />)
    expect(await screen.findByText(/进入对话 3 次/)).toBeTruthy()
    expect(screen.getByText('已登记访客（含口令）')).toBeTruthy()
    for (const status of ['跟随源文件更新', '固定版本', '同步延迟', '源文件已变更，停止同步']) {
      expect(screen.getByText(status)).toBeTruthy()
    }
  })

  it('renders the empty state instead of crashing when the wire items key is missing or not an array', async () => {
    vi.mocked(api.listAdminSessionShares).mockResolvedValue({
      policy: samplePolicy,
      items: undefined as never,
    })
    render(<SessionSharesPage />)
    expect(await screen.findByRole('button', { name: '保存策略' })).toBeTruthy()
    expect(screen.queryByText('线上发布检查')).toBeNull()
  })
})
