import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api.ts'
import { BrowserProfilesPage } from './BrowserProfilesPage.tsx'

vi.mock('../api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.ts')>()
  return {
    ...actual,
    getAdminBrowserProfileEngine: vi.fn(),
    listAdminBrowserProfiles: vi.fn(),
    getAdminBrowserProfileDetail: vi.fn(),
    createAdminBrowserProfile: vi.fn(),
    updateAdminBrowserProfile: vi.fn(),
    deleteAdminBrowserProfile: vi.fn(),
    resetAdminBrowserProfile: vi.fn(),
    createAdminBrowserProfileGrant: vi.fn(),
    revokeAdminBrowserProfileGrant: vi.fn(),
    listUsers: vi.fn(),
    listProjects: vi.fn(),
  }
})

const sampleProfile: api.AdminBrowserProfile = {
  id: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  nodeId: '33333333-3333-4333-8333-333333333333',
  nodeName: 'mac-mini',
  scope: 'system',
  ownerUserId: null,
  ownerPublicId: null,
  ownerUsername: null,
  sourceKind: 'managed',
  displayName: 'Google 运营主号',
  siteTags: ['google.com', 'ads.google.com'],
  notes: '公共 Google 账号',
  storageSubpath: '11111111-1111-4111-8111-111111111111',
  hostUserDataDir: null,
  hostProfileDirectory: null,
  fingerprint: {
    version: 1,
    seed: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    platform: 'macOS',
    platformString: 'MacIntel',
    chromeMajorVersion: '136',
    chromeFullVersion: '136.0.7103.93',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
    secChUa: '"Chromium";v="136", "Google Chrome";v="136", "Not.A/Brand";v="99"',
    secChUaPlatform: '"macOS"',
    secChUaArch: 'arm',
    locale: 'zh-CN',
    acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
    timezoneId: 'Asia/Shanghai',
    viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
    screen: { width: 1440, height: 900, colorDepth: 24 },
    hardwareConcurrency: 8,
    deviceMemory: 16,
    webrtcPolicy: 'default',
    lockedAt: '2026-12-26T00:00:00.000Z',
    collisionKey: 'macOS|136|1440x900@2|1440x900x24|cpu8|mem16|zh-CN|Asia/Shanghai|direct',
  },
  policy: {
    disableDevtools: true,
    urlPolicyMode: 'denylist',
    allowedDomains: [],
    deniedUrlPatterns: ['myaccount.google.com/security*'],
  },
  idleReleaseSeconds: 1800,
  status: 'active',
  lastVerifiedLoginAt: null,
  createdAt: '2026-12-26T00:00:00.000Z',
  updatedAt: '2026-12-26T00:00:00.000Z',
  activeLease: null,
  queueDepth: 0,
}

describe('BrowserProfilesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.getAdminBrowserProfileEngine).mockResolvedValue({
      enabled: true,
      nodeId: sampleProfile.nodeId,
      engine: { available: true, executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', hasXvfb: false },
      hostMountAllowedRoots: ['/srv/chrome-profiles'],
      defaultDeniedUrlPatterns: ['myaccount.google.com/security*'],
    })
    vi.mocked(api.listAdminBrowserProfiles).mockResolvedValue({
      items: [sampleProfile],
      nodeId: sampleProfile.nodeId,
    })
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValue({
      profile: sampleProfile,
      grants: [],
      queue: [],
      audit: [],
    })
    vi.mocked(api.listUsers).mockResolvedValue([
      { id: 7, username: 'alice', displayName: 'Alice', role: 'user', status: 'active', homePath: '/u/alice', mustChangePassword: false, autoReviewEligible: false, port: null, instanceState: 'stopped' },
    ])
    vi.mocked(api.listProjects).mockResolvedValue([
      { id: 12, name: 'Growth Ops', path: '/p/growth', memberCount: 3 },
    ])
    vi.mocked(api.createAdminBrowserProfile).mockResolvedValue({ profile: sampleProfile })
    vi.mocked(api.createAdminBrowserProfileGrant).mockResolvedValue({
      grant: {
        id: '44444444-4444-4444-8444-444444444444',
        profileId: sampleProfile.id,
        targetKind: 'user_runtime',
        targetUserId: '55555555-5555-4555-8555-555555555555',
        targetPublicUserId: 7,
        targetUsername: 'alice',
        targetProjectId: null,
        targetPublicProjectId: null,
        targetProjectName: null,
        allowAgentUse: true,
        allowProjectRoMembers: false,
        expiresAt: null,
        createdAt: '2026-12-26T00:00:00.000Z',
        revokedAt: null,
      },
    })
    vi.mocked(api.resetAdminBrowserProfile).mockResolvedValue({ reset: true, profile: sampleProfile })
    vi.mocked(api.updateAdminBrowserProfile).mockResolvedValue({ profile: sampleProfile })
  })

  afterEach(() => { cleanup() })

  it('lists profiles with plaintext fingerprint summary and displays full plaintext fingerprint inspector in detail view', async () => {
    render(<BrowserProfilesPage />)
    expect(await screen.findByText('Google 运营主号')).toBeTruthy()
    expect(screen.getByTestId('engine-status').textContent).toContain('Google Chrome')
    expect(screen.getByText(/macOS · Chrome 136 · zh-CN · Asia\/Shanghai/)).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: '管理详情' }))
    const inspector = await screen.findByTestId('plaintext-fingerprint-inspector')
    expect(inspector.textContent).toContain(sampleProfile.fingerprint.seed)
    expect(inspector.textContent).toContain(sampleProfile.fingerprint.userAgent)
    expect(inspector.textContent).toContain(sampleProfile.fingerprint.collisionKey)
    expect(inspector.textContent).toContain('8 cores / 16 GiB')

    // Grants tab creates a Runtime grant cleanly
    await userEvent.click(screen.getByRole('tab', { name: /Runtime 授权/ }))
    const select = screen.getByLabelText('选择用户')
    await userEvent.selectOptions(select, '7')
    await userEvent.click(screen.getByRole('button', { name: '添加授权' }))
    expect(api.createAdminBrowserProfileGrant).toHaveBeenCalledWith(sampleProfile.id, expect.objectContaining({
      targetKind: 'user_runtime',
      targetPublicUserId: 7,
      allowAgentUse: true,
    }))
  })

  it('creates a new system browser profile via dialog and supports session reset confirmation', async () => {
    render(<BrowserProfilesPage />)
    expect(await screen.findByText('Google 运营主号')).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: '新建系统身份' }))
    const dialog = screen.getByRole('dialog')
    await userEvent.type(within(dialog).getByLabelText('身份名称'), 'AWS 生产控制台')
    await userEvent.click(within(dialog).getByRole('button', { name: '创建身份' }))
    expect(api.createAdminBrowserProfile).toHaveBeenCalledWith(expect.objectContaining({
      sourceKind: 'managed',
      displayName: 'AWS 生产控制台',
    }))

    expect(await screen.findByTestId('plaintext-fingerprint-inspector')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '一键重置登录态' }))
    const confirm = screen.getByRole('dialog')
    await userEvent.click(within(confirm).getByRole('button', { name: '确认重置' }))
    expect(api.resetAdminBrowserProfile).toHaveBeenCalledWith(sampleProfile.id)
  })
})
