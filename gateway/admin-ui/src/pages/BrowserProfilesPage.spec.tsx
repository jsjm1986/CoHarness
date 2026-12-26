import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api.ts'
import { BrowserProfilesPage } from './BrowserProfilesPage.tsx'

const fakeRfbInstances: Array<EventTarget & {
  url: string
  options?: unknown
  viewOnly: boolean
  scaleViewport: boolean
  resizeSession: boolean
  focusOnClick: boolean
  disconnected: boolean
  pasted: string[]
  clipboardPasteFrom(text: string): void
  disconnect(): void
}> = []

vi.mock('@novnc/novnc/lib/rfb.js', () => {
  class FakeRfb extends EventTarget {
    viewOnly = false
    scaleViewport = false
    resizeSession = false
    focusOnClick = false
    disconnected = false
    pasted: string[] = []
    constructor(readonly target: HTMLElement, readonly url: string, readonly options?: unknown) {
      super()
      fakeRfbInstances.push(this)
    }
    clipboardPasteFrom(text: string) { this.pasted.push(text) }
    disconnect() { this.disconnected = true }
  }
  return { default: FakeRfb }
})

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
    confirmAdminBrowserLogin: vi.fn(),
    forceReleaseAdminBrowserProfile: vi.fn(),
    startAdminBrowserMaintenanceSession: vi.fn(),
    restartAdminBrowserMaintenanceSession: vi.fn(),
    checkAdminBrowserProxy: vi.fn(),
    checkAdminBrowserProfileProxy: vi.fn(),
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
  engineKind: 'camoucat_vnc',
  displayName: 'Google 运营主号',
  siteTags: ['google.com', 'ads.google.com'],
  notes: '公共 Google 账号',
  storageSubpath: '11111111-1111-4111-8111-111111111111',
  hostUserDataDir: null,
  hostProfileDirectory: null,
  fingerprint: {
    version: 1,
    seed: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    fingerprintSeed: 1847291042,
    proxyServer: 'http://proxy.example:8080',
    enforcementLevel: 'cpp_kernel',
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
    webglVendor: 'Apple',
    webglRenderer: 'Apple M3 Pro',
    cpuManufacturer: 'Apple',
    audioSampleRate: 48000,
    audioMaxChannelCount: 2,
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
  lastExitIp: '51.68.172.127',
  lastExitCountry: 'FR',
  lastExitAsn: 'AS16276',
  lastExitOrg: 'OVH SAS',
  lastExitRisk: 'high_datacenter',
  lastProxyCheckedAt: '2026-12-26T00:10:00.000Z',
  ipCollisions: [{ profileId: '99999999-9999-4999-8999-999999999999', displayName: 'GitHub 备号', sharedSiteTags: ['google.com'] }],
  createdAt: '2026-12-26T00:00:00.000Z',
  updatedAt: '2026-12-26T00:00:00.000Z',
  activeLease: null,
  queueDepth: 0,
}

describe('BrowserProfilesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fakeRfbInstances.length = 0
    vi.mocked(api.getAdminBrowserProfileEngine).mockResolvedValue({
      enabled: true,
      nodeId: sampleProfile.nodeId,
      engine: {
        available: true,
        executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        hasXvfb: false,
        resolvedVncBackend: 'docker_xvfb',
        engines: {
          chromium_lite: { available: true, detail: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
          chromium_headed_vnc: { available: true, detail: 'docker_xvfb' },
          camoucat_vnc: { available: true, detail: '/opt/camoucat/camoucat' },
          fingerprint_chromium_vnc: { available: false, detail: 'not installed' },
        },
      },
      hostMountAllowedRoots: ['/srv/chrome-profiles'],
      defaultDeniedUrlPatterns: ['myaccount.google.com/security*'],
      clashMultiportGuide: 'listeners:\n  - name: acct-a\n    type: http\n    port: 7901',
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
    const maintenanceLease: api.AdminBrowserProfileLease = {
      id: 'lease-m1',
      fencing: 1,
      holderKey: 'admin:1',
      holderKind: 'admin_maintenance',
      runtimeId: null,
      rootSessionId: null,
      actorUserId: '55555555-5555-4555-8555-555555555555',
      actorPublicId: 1,
      actorUsername: 'admin',
      controlOwner: 'human',
      handoffReason: null,
      state: 'held',
      acquiredAt: '2026-12-26T00:10:00.000Z',
      heartbeatAt: '2026-12-26T00:10:00.000Z',
      lastActivityAt: '2026-12-26T00:10:00.000Z',
    }
    vi.mocked(api.forceReleaseAdminBrowserProfile).mockResolvedValue({ releasedLeaseId: 'lease-m1', promotedLease: null })
    vi.mocked(api.checkAdminBrowserProxy).mockResolvedValue({
      check: {
        proxyServer: 'http://127.0.0.1:7901',
        exitIp: '203.0.113.55',
        countryCode: 'US',
        colo: 'IAD',
        asn: 'AS7922',
        org: 'COMCAST-7922',
        risk: 'low_isp_or_residential',
        riskSignals: [],
        suggestedTimezone: 'America/New_York',
        suggestedLocale: 'en-US',
        checkedAt: '2026-12-26T00:12:00.000Z',
      },
    })
    vi.mocked(api.checkAdminBrowserProfileProxy).mockResolvedValue({
      check: {
        proxyServer: null,
        exitIp: '51.68.172.127',
        countryCode: 'FR',
        colo: 'CDG',
        asn: 'AS16276',
        org: 'OVH SAS',
        risk: 'high_datacenter',
        riskSignals: ['datacenter_asn'],
        suggestedTimezone: 'Europe/Paris',
        suggestedLocale: 'fr-FR',
        checkedAt: '2026-12-26T00:15:00.000Z',
      },
      profile: sampleProfile,
      collisions: sampleProfile.ipCollisions ?? [],
    })
    vi.mocked(api.startAdminBrowserMaintenanceSession).mockResolvedValue({
      lease: maintenanceLease,
      engineKind: 'camoucat_vnc',
      streamMode: 'vnc',
      vncBackend: 'docker_xvfb',
      vncPassword: 'pw-secret',
      vncWsPath: '/api/browser-profiles/vnc?ticket=tkt-vnc-1',
      streamTicket: 'tkt-vnc-1',
      wsPath: '/api/browser-profiles/vnc?ticket=tkt-vnc-1',
    })
    vi.mocked(api.restartAdminBrowserMaintenanceSession).mockResolvedValue({
      restarted: true,
      lease: maintenanceLease,
      engineKind: 'camoucat_vnc',
      streamMode: 'vnc',
      vncBackend: 'docker_xvfb',
      vncPassword: 'pw-secret-2',
      vncWsPath: '/api/browser-profiles/vnc?ticket=tkt-vnc-2',
      streamTicket: 'tkt-vnc-2',
      wsPath: '/api/browser-profiles/vnc?ticket=tkt-vnc-2',
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('announces only completed clipboard writes and clears the previous result on retry', async () => {
    const fingerprint = { ...sampleProfile.fingerprint, locale: 'fr-FR' }
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValue({
      profile: { ...sampleProfile, fingerprint }, grants: [], queue: [], audit: [],
    })
    const first = Promise.withResolvers<void>()
    const retry = Promise.withResolvers<void>()
    const write = vi.spyOn(navigator.clipboard, 'writeText')
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise).mockResolvedValue(undefined)
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    const copy = await screen.findByRole('button', { name: '复制明文指纹 JSON' })
    await userEvent.click(copy)
    expect(write.mock.calls[0]?.[0] === JSON.stringify(fingerprint, null, 2)).toBe(true)
    expect(screen.queryByText('已复制明文指纹 JSON')).toBeNull()
    await act(async () => { first.resolve() })
    expect(screen.getByRole('status').textContent).toBe('已复制明文指纹 JSON')

    await userEvent.click(copy)
    expect(screen.queryByText('已复制明文指纹 JSON')).toBeNull()
    await act(async () => { retry.reject(new Error('private clipboard error')) })
    expect(screen.getByRole('alert').textContent).toBe('复制失败，请检查浏览器的剪贴板权限后重试')
    expect(screen.queryByText('已复制明文指纹 JSON')).toBeNull()
    await userEvent.click(copy)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('已复制明文指纹 JSON')
    expect(write).toHaveBeenCalledTimes(3)
  })

  it('keeps a pending copy local to the open fingerprint overview', async () => {
    const pending = Promise.withResolvers<void>()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockReturnValue(pending.promise)
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    const copy = await screen.findByRole('button', { name: '复制明文指纹 JSON' })
    await userEvent.click(copy)
    await userEvent.click(copy)
    expect(write).toHaveBeenCalledTimes(1)
    await userEvent.click(screen.getByRole('tab', { name: /Runtime 授权/ }))
    await act(async () => { pending.resolve() })
    await userEvent.click(screen.getByRole('tab', { name: '概览与明文指纹' }))
    expect(screen.queryByText('已复制明文指纹 JSON')).toBeNull()
  })

  it('discards an earlier copy result when a new fingerprint revision is saved in place', async () => {
    const pending = Promise.withResolvers<void>()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockReturnValueOnce(pending.promise).mockResolvedValue(undefined)
    const fingerprint = { ...sampleProfile.fingerprint, locale: 'de-DE' }
    vi.mocked(api.updateAdminBrowserProfile).mockResolvedValue({
      profile: { ...sampleProfile, fingerprint, updatedAt: '2026-12-26T00:20:00.000Z' },
    })
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(await screen.findByRole('button', { name: '复制明文指纹 JSON' }))
    await userEvent.click(screen.getByRole('button', { name: '编辑指纹' }))
    await userEvent.click(screen.getByRole('button', { name: '保存指纹' }))
    await screen.findByText('de-DE')
    await act(async () => { pending.resolve() })
    expect(screen.queryByText('已复制明文指纹 JSON')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: '复制明文指纹 JSON' }))
    expect(write.mock.calls[1]?.[0] === JSON.stringify(fingerprint, null, 2)).toBe(true)
  })

  it('reports an unavailable clipboard in the selected language without claiming success', async () => {
    vi.stubGlobal('localStorage', { getItem: () => 'en' })
    vi.stubGlobal('navigator', { clipboard: undefined })
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: 'Manage' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Copy Plaintext JSON' }))
    expect(screen.queryByText('Copied plaintext fingerprint JSON')).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe('Copy failed. Check clipboard access in your browser and try again.')
  })

  it('lists profiles with engine, exit-IP risk badges, C++ plaintext fingerprint inspector, and Runtime grants', async () => {
    render(<BrowserProfilesPage />)
    expect(await screen.findByText('Google 运营主号')).toBeTruthy()
    expect(screen.getByTestId('engine-status').textContent).toContain('L3 Camoucat')
    expect(screen.getByTestId('engine-status').textContent).toContain('docker_xvfb')
    expect(screen.getByText('VPS IP')).toBeTruthy()
    expect(screen.getByText('IP 冲突')).toBeTruthy()
    expect(screen.getByText(/macOS · Chrome 136 · zh-CN · Asia\/Shanghai/)).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: '管理详情' }))
    const inspector = await screen.findByTestId('plaintext-fingerprint-inspector')
    expect(inspector.textContent).toContain('C++ 内核真实隔离')
    expect(inspector.textContent).toContain('Apple / Apple M3 Pro')
    expect(inspector.textContent).toContain('48000 Hz / 2 ch')
    expect(inspector.textContent).toContain('1847291042')
    expect(inspector.textContent).toContain(sampleProfile.fingerprint.seed)
    expect(inspector.textContent).toContain(sampleProfile.fingerprint.userAgent)
    expect(inspector.textContent).toContain(sampleProfile.fingerprint.collisionKey)
    expect(inspector.textContent).toContain('8 cores / 16 GiB')
    expect(screen.getByTestId('detail-proxy-risk-card').textContent).toContain('GitHub 备号')

    // Grants tab creates a Runtime grant cleanly
    await userEvent.click(screen.getByRole('tab', { name: /Runtime 授权/ }))
    const select = screen.getByLabelText('选择用户')
    await userEvent.selectOptions(select, '7')
    const expiry = screen.getByPlaceholderText('24')
    for (const invalid of ['0', '-1', 'oops']) {
      await userEvent.type(expiry, invalid)
      await userEvent.click(screen.getByRole('button', { name: '添加授权' }))
      expect(api.createAdminBrowserProfileGrant).not.toHaveBeenCalled()
      await userEvent.clear(expiry)
    }
    await userEvent.click(screen.getByRole('button', { name: '添加授权' }))
    expect(api.createAdminBrowserProfileGrant).toHaveBeenCalledWith(sampleProfile.id, expect.objectContaining({
      targetKind: 'user_runtime',
      targetPublicUserId: 7,
      allowAgentUse: true,
    }))
  })

  it('preserves proxy credentials when saving a fingerprint with the displayed proxy unchanged', async () => {
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(await screen.findByRole('button', { name: '编辑指纹' }))
    await userEvent.click(screen.getByRole('button', { name: '保存指纹' }))
    expect(api.updateAdminBrowserProfile).toHaveBeenCalledOnce()
    expect(vi.mocked(api.updateAdminBrowserProfile).mock.calls[0]![1].fingerprint).not.toHaveProperty('proxyServer')
  })

  it('creates a camoucat_vnc profile with proxy risk check, geo alignment, Clash guide, and supports reset confirmation', async () => {
    render(<BrowserProfilesPage />)
    expect(await screen.findByText('Google 运营主号')).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: '新建系统身份' }))
    const dialog = screen.getByRole('dialog')
    await userEvent.type(within(dialog).getByLabelText('身份名称'), 'AWS 生产控制台')
    await userEvent.click(within(dialog).getByRole('button', { name: '体检出口 IP 与机房风险' }))
    expect(await within(dialog).findByText(/203\.0\.113\.55/)).toBeTruthy()

    await userEvent.click(within(dialog).getByRole('button', { name: '一键按出口地区对齐时区与语言' }))
    expect((within(dialog).getByLabelText('时区 (timezoneId)') as HTMLInputElement).value).toBe('America/New_York')
    expect((within(dialog).getByLabelText('语言 (locale)') as HTMLInputElement).value).toBe('en-US')

    await userEvent.click(within(dialog).getByRole('button', { name: '查看 Clash / Mihomo 多账号独立端口配置参考' }))
    expect(within(dialog).getByText(/port: 7901/)).toBeTruthy()

    await userEvent.click(within(dialog).getByRole('button', { name: '创建身份' }))
    expect(api.createAdminBrowserProfile).toHaveBeenCalledWith(expect.objectContaining({
      sourceKind: 'managed',
      engineKind: 'camoucat_vnc',
      displayName: 'AWS 生产控制台',
      fingerprint: expect.objectContaining({ timezoneId: 'America/New_York', locale: 'en-US' }),
    }))

    expect(await screen.findByTestId('plaintext-fingerprint-inspector')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '一键重置登录态' }))
    const confirm = screen.getByRole('dialog')
    await userEvent.click(within(confirm).getByRole('button', { name: '确认重置' }))
    expect(api.resetAdminBrowserProfile).toHaveBeenCalledWith(sampleProfile.id)
  })

  it('opens zero-CDP VNC maintenance viewer, performs graceful restart and detail proxy check, then releases', async () => {
    render(<BrowserProfilesPage />)
    expect(await screen.findByText('Google 运营主号')).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: '管理详情' }))
    await screen.findByTestId('detail-proxy-risk-card')

    await userEvent.click(screen.getByRole('button', { name: '体检出口 IP 与机房风险' }))
    expect(api.checkAdminBrowserProfileProxy).toHaveBeenCalledWith(sampleProfile.id)

    await userEvent.click(screen.getByRole('button', { name: '打开维护登录窗口' }))
    const vncViewer = await screen.findByTestId('maintenance-vnc-viewer')
    expect(fakeRfbInstances).toHaveLength(1)
    expect(fakeRfbInstances[0]!.url).toContain('/api/browser-profiles/vnc?ticket=tkt-vnc-1')

    act(() => { fakeRfbInstances[0]!.dispatchEvent(new Event('connect')) })
    expect(vncViewer.textContent).toContain('已连接 · 零 CDP 原生有头浏览器')

    await userEvent.click(within(vncViewer).getByRole('button', { name: '优雅重启验证持久化' }))
    expect(api.restartAdminBrowserMaintenanceSession).toHaveBeenCalledWith(sampleProfile.id)
    expect(fakeRfbInstances).toHaveLength(2)
    expect(fakeRfbInstances[0]!.disconnected).toBe(true)
    expect(fakeRfbInstances[1]!.url).toContain('/api/browser-profiles/vnc?ticket=tkt-vnc-2')

    await userEvent.click(within(vncViewer).getByRole('button', { name: '完成登录并释放' }))
    expect(api.confirmAdminBrowserLogin).toHaveBeenCalledWith(sampleProfile.id, 'lease-m1')
    expect(api.forceReleaseAdminBrowserProfile).not.toHaveBeenCalled()
  })
})
