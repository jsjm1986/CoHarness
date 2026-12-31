import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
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

const sampleGrant: api.AdminBrowserProfileGrant = {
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
}

const temporaryExit: api.AdminProxyExitCheckResult = {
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
}

const savedExit: api.AdminProxyExitCheckResult = {
  proxyServer: sampleProfile.fingerprint.proxyServer ?? null,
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
}

const secondProfile = { ...sampleProfile, id: '22222222-1111-4111-8111-111111111111', displayName: '第二个身份' }
type Detail = Awaited<ReturnType<typeof api.getAdminBrowserProfileDetail>>

function detail(profile: api.AdminBrowserProfile = sampleProfile): Detail {
  return { profile, grants: [], queue: [], audit: [] }
}

function showBothProfiles() {
  vi.mocked(api.listAdminBrowserProfiles).mockResolvedValue({
    items: [sampleProfile, secondProfile], nodeId: sampleProfile.nodeId,
  })
  render(<BrowserProfilesPage />)
  return screen.findAllByRole('button', { name: '管理详情' })
}

describe('BrowserProfilesPage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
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
      grant: sampleGrant,
    })
    vi.mocked(api.resetAdminBrowserProfile).mockResolvedValue({ reset: true, profile: sampleProfile })
    vi.mocked(api.updateAdminBrowserProfile).mockResolvedValue({ profile: sampleProfile })
    vi.mocked(api.forceReleaseAdminBrowserProfile).mockResolvedValue({ releasedLeaseId: 'lease-m1', promotedLease: null })
    vi.mocked(api.checkAdminBrowserProxy).mockResolvedValue({
      check: temporaryExit,
    })
    vi.mocked(api.checkAdminBrowserProfileProxy).mockResolvedValue({
      check: savedExit,
      profile: { ...sampleProfile, lastProxyCheckedAt: '2026-12-26T00:15:00.000Z' },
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

  it('keeps the selected identity and grant destination when the previous profile finishes last', async () => {
    const first = Promise.withResolvers<Detail>()
    const read = vi.mocked(api.getAdminBrowserProfileDetail).mockReturnValueOnce(first.promise)
      .mockResolvedValue(detail(secondProfile))
    const choices = await showBothProfiles()
    await userEvent.click(choices[0]!)
    await userEvent.click(choices[1]!)
    await screen.findByRole('heading', { name: secondProfile.displayName })
    await act(async () => { first.resolve(detail()) })
    expect(screen.getByRole('heading', { name: secondProfile.displayName })).toBeTruthy()
    expect(read.mock.calls.map(([id]) => id)).toEqual([sampleProfile.id, secondProfile.id])
    expect(read.mock.calls[0]![1]?.aborted).toBe(true)
    await userEvent.click(screen.getByRole('tab', { name: /Runtime 授权/ }))
    await userEvent.selectOptions(screen.getByLabelText('选择用户'), '7')
    await userEvent.click(screen.getByRole('button', { name: '添加授权' }))
    expect(api.createAdminBrowserProfileGrant).toHaveBeenCalledWith(secondProfile.id, expect.objectContaining({ targetPublicUserId: 7 }))
  })

  it('ignores a previous visit to the same identity and a late error from the intervening profile', async () => {
    const first = Promise.withResolvers<Detail>()
    const other = Promise.withResolvers<Detail>()
    const latest = Promise.withResolvers<Detail>()
    const read = vi.mocked(api.getAdminBrowserProfileDetail)
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(other.promise).mockReturnValueOnce(latest.promise)
    const choices = await showBothProfiles()
    for (const index of [0, 1, 0]) await userEvent.click(choices[index]!)
    await act(async () => { other.reject(new Error('previous profile')) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('正在加载浏览器身份…')).toBeTruthy()
    await act(async () => { latest.resolve(detail({ ...sampleProfile, displayName: '当前版本' })) })
    await userEvent.click(screen.getByRole('button', { name: '编辑指纹' }))
    const locale = screen.getByRole<HTMLInputElement>('textbox', { name: '语言 (locale)' })
    await userEvent.clear(locale)
    await userEvent.type(locale, 'fr-FR')
    await act(async () => { first.resolve(detail()) })
    expect(screen.getByRole('heading', { name: '当前版本' })).toBeTruthy()
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: '语言 (locale)' }).value).toBe('fr-FR')
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('discards a mismatched response and retries the selected profile without a second selection', async () => {
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail(secondProfile))
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    expect(screen.queryByRole('button', { name: '打开维护登录窗口' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: '重试读取身份' }))
    await screen.findByRole('heading', { name: sampleProfile.displayName })
    expect(api.getAdminBrowserProfileDetail).toHaveBeenCalledTimes(2)
  })

  it('keeps unsaved policy and fingerprint edits across refresh and ignores a superseded read failure', async () => {
    const stale = Promise.withResolvers<Detail>()
    const current = Promise.withResolvers<Detail>()
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(await screen.findByRole('button', { name: '编辑指纹' }))
    await userEvent.type(screen.getByRole<HTMLInputElement>('textbox', { name: '语言 (locale)' }), '-draft')
    await userEvent.click(screen.getByRole('tab', { name: '安全策略' }))
    const denied = screen.getByLabelText<HTMLTextAreaElement>('拦截 URL 规则（每行一个，支持通配符 *）')
    await userEvent.clear(denied)
    await userEvent.type(denied, 'draft.test')
    const read = vi.mocked(api.getAdminBrowserProfileDetail).mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise)
    const refresh = screen.getByRole('button', { name: '刷新' })
    await userEvent.click(refresh)
    await userEvent.click(refresh)
    expect(read).toHaveBeenCalledTimes(3)
    await act(async () => { stale.reject(new Error('stale')) })
    expect(screen.getByText('正在加载浏览器身份…')).toBeTruthy()
    await act(async () => { current.resolve(detail({ ...sampleProfile, displayName: '刷新后' })) })
    expect(screen.getByRole('heading', { name: '刷新后' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: /拦截 URL 规则/ }).value).toBe('draft.test')
    await userEvent.click(screen.getByRole('tab', { name: '概览与明文指纹' }))
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: '语言 (locale)' }).value).toBe('zh-CN-draft')
  })

  it('shows existing grants with a slow directory, blocks both kinds on failure and retries only the failed read', async () => {
    const users = Promise.withResolvers<api.AdminUser[]>()
    const retry = Promise.withResolvers<api.AdminUser[]>()
    vi.mocked(api.listUsers).mockReturnValueOnce(users.promise).mockReturnValueOnce(retry.promise)
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce({ ...detail(), grants: [sampleGrant] })
    vi.mocked(api.revokeAdminBrowserProfileGrant).mockResolvedValue({ revoked: true })
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(screen.getByRole('tab', { name: /Runtime 授权/ }))
    expect(screen.getByText('alice')).toBeTruthy()
    expect(screen.getByText('正在加载授权目录…')).toBeTruthy()
    const add = screen.getByRole<HTMLButtonElement>('button', { name: '添加授权' })
    expect(add.disabled).toBe(true)
    await act(async () => { users.reject(new Error('private directory error')) })
    expect(screen.getByRole('alert').textContent).toContain('用户目录加载失败')
    expect(screen.getByLabelText<HTMLSelectElement>('选择用户').disabled).toBe(true)
    await userEvent.selectOptions(screen.getByLabelText('授权目标类型'), 'project_runtime')
    expect(screen.getByLabelText<HTMLSelectElement>('选择项目').disabled).toBe(true)
    await userEvent.click(add)
    expect(api.createAdminBrowserProfileGrant).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: '撤销' }))
    expect(api.revokeAdminBrowserProfileGrant).toHaveBeenCalledWith(sampleProfile.id, sampleGrant.id)
    expect(screen.queryByText('alice')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: '重试用户目录' }))
    expect(add.disabled).toBe(true)
    await act(async () => { retry.resolve([]) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(api.listUsers).toHaveBeenCalledTimes(2)
    expect(api.listUsers).toHaveBeenCalledWith('organization', expect.any(AbortSignal))
    expect(api.listProjects).toHaveBeenCalledExactlyOnceWith(undefined, undefined, expect.any(AbortSignal))
    expect(api.getAdminBrowserProfileDetail).toHaveBeenCalledTimes(2)
    await userEvent.selectOptions(screen.getByLabelText('选择项目'), '12')
    await userEvent.click(add)
    expect(api.createAdminBrowserProfileGrant).toHaveBeenCalledExactlyOnceWith(sampleProfile.id, expect.objectContaining({
      targetKind: 'project_runtime', targetPublicProjectId: 12, allowProjectRoMembers: false,
    }))
  })

  it('keeps new grants paused until both retries succeed and distinguishes an empty directory', async () => {
    vi.mocked(api.listUsers).mockRejectedValueOnce(new Error('users')).mockResolvedValueOnce([])
    vi.mocked(api.listProjects).mockRejectedValueOnce(new Error('projects'))
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(screen.getByRole('tab', { name: /Runtime 授权/ }))
    expect(screen.getAllByRole('alert')).toHaveLength(2)
    await userEvent.click(screen.getByRole('button', { name: '重试用户目录' }))
    expect(screen.getByRole('alert').textContent).toContain('项目目录加载失败')
    expect(screen.getByLabelText<HTMLSelectElement>('选择用户').disabled).toBe(true)
    await userEvent.click(screen.getByRole('button', { name: '重试项目目录' }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('暂无可选用户')).toBeTruthy()
    expect(api.listUsers).toHaveBeenCalledTimes(2)
    expect(api.listProjects).toHaveBeenCalledTimes(2)
    expect(api.getAdminBrowserProfileDetail).toHaveBeenCalledTimes(1)
  })

  it('does not reuse a selected user after refresh loses the project directory or the user disappears', async () => {
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(screen.getByRole('tab', { name: /Runtime 授权/ }))
    await userEvent.selectOptions(screen.getByLabelText('选择用户'), '7')
    vi.mocked(api.listUsers).mockResolvedValueOnce([])
    vi.mocked(api.listProjects).mockRejectedValueOnce(new Error('projects'))
    await userEvent.click(screen.getByRole('button', { name: '刷新' }))
    const add = screen.getByRole<HTMLButtonElement>('button', { name: '添加授权' })
    expect(add.disabled).toBe(true)
    await userEvent.click(screen.getByRole('button', { name: '重试项目目录' }))
    expect(add.disabled).toBe(true)
    await userEvent.click(add)
    expect(api.createAdminBrowserProfileGrant).not.toHaveBeenCalled()
  })

  it('does not publish an old directory failure or carry a target to another profile', async () => {
    const slow = Promise.withResolvers<api.Project[]>()
    vi.mocked(api.listProjects).mockReturnValueOnce(slow.promise)
    const choices = await showBothProfiles()
    await userEvent.click(choices[0]!)
    await userEvent.click(screen.getByRole('button', { name: '返回列表' }))
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail(secondProfile))
    await userEvent.click(screen.getAllByRole('button', { name: '管理详情' })[1]!)
    await userEvent.click(screen.getByRole('tab', { name: /Runtime 授权/ }))
    await userEvent.selectOptions(screen.getByLabelText('选择用户'), '7')
    await act(async () => { slow.reject(new Error('obsolete projects')) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByLabelText<HTMLSelectElement>('选择用户').value).toBe('7')
    await userEvent.click(screen.getByRole('button', { name: '返回列表' }))
    await userEvent.click(screen.getAllByRole('button', { name: '管理详情' })[0]!)
    await userEvent.click(screen.getByRole('tab', { name: /Runtime 授权/ }))
    expect(screen.getByLabelText<HTMLSelectElement>('选择用户').value).toBe('')
    expect(vi.mocked(api.listProjects).mock.calls[0]![2]?.aborted).toBe(true)
  })

  async function openPolicy(profile: api.AdminBrowserProfile = sampleProfile) {
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail(profile))
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(screen.getByRole('tab', { name: '安全策略' }))
    return {
      idle: screen.getByRole<HTMLInputElement>('textbox', { name: /空闲自动释放/ }),
      save: screen.getByRole<HTMLButtonElement>('button', { name: '保存安全策略' }),
    }
  }

  it.each([
    [60, '1'], [61, '1:01'], [89, '1:29'], [90, '1:30'], [119, '1:59'], [120, '2'],
    [86399, '1439:59'], [86400, '1440'],
  ] as const)('shows %i seconds as %s and omits the duration when disabling a restriction', async (idleReleaseSeconds, shown) => {
    const { idle, save } = await openPolicy({ ...sampleProfile, idleReleaseSeconds })
    expect(idle.value).toBe(shown)
    await userEvent.click(screen.getByRole('checkbox', { name: /禁用 DevTools/ }))
    await userEvent.click(save)
    expect(api.updateAdminBrowserProfile).toHaveBeenCalledExactlyOnceWith(sampleProfile.id, { disableDevtools: false })
  })

  it('skips unchanged policy writes and follows a refresh after equivalent duration and rule edits', async () => {
    const { idle, save } = await openPolicy({ ...sampleProfile, idleReleaseSeconds: 90 })
    await userEvent.click(save)
    expect(api.updateAdminBrowserProfile).not.toHaveBeenCalled()
    await userEvent.clear(idle)
    await userEvent.type(idle, '1.50')
    const denied = screen.getByRole<HTMLTextAreaElement>('textbox', { name: /拦截 URL 规则/ })
    await userEvent.type(denied, ' {enter}  myaccount.google.com/security*')
    await userEvent.click(save)
    expect(api.updateAdminBrowserProfile).not.toHaveBeenCalled()
    const profile = { ...sampleProfile, idleReleaseSeconds: 61, policy: { ...sampleProfile.policy, deniedUrlPatterns: ['new.test'] } }
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail(profile))
    await userEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(idle.value).toBe('1:01')
    expect(denied.value).toBe('new.test')
    expect(save.disabled).toBe(true)
  })

  it('sends explicit empty lists and a mode switch while omitting a reverted duration', async () => {
    const policy = { ...sampleProfile.policy, allowedDomains: ['old.test'] }
    const { idle, save } = await openPolicy({ ...sampleProfile, policy, idleReleaseSeconds: 90 })
    await userEvent.clear(idle)
    await userEvent.type(idle, '20')
    await userEvent.clear(idle)
    await userEvent.type(idle, '1:30')
    await userEvent.selectOptions(screen.getByLabelText('URL 过滤模式'), 'allowlist')
    await userEvent.clear(screen.getByLabelText(/允许访问的域名/))
    await userEvent.clear(screen.getByLabelText(/拦截 URL 规则/))
    await userEvent.click(save)
    expect(api.updateAdminBrowserProfile).toHaveBeenCalledExactlyOnceWith(sampleProfile.id, {
      urlPolicyMode: 'allowlist', allowedDomains: [], deniedUrlPatterns: [],
    })
  })

  it('keeps invalid durations visible without writing other edits and accepts exact decimal minutes', async () => {
    const { idle, save } = await openPolicy()
    await userEvent.click(screen.getByRole('checkbox', { name: /禁用 DevTools/ }))
    for (const raw of ['', '0', '0:59', 'abc', '1:60', '1:5', '1440:01', '1441', '1.01', '1.50000000000000001']) {
      await userEvent.clear(idle)
      if (raw) await userEvent.type(idle, raw)
      await userEvent.click(save)
      expect(api.updateAdminBrowserProfile).not.toHaveBeenCalled()
      expect(idle.getAttribute('aria-invalid')).toBe('true')
      expect(screen.getByRole('alert').textContent).toContain('整秒')
    }
    await userEvent.clear(idle)
    await userEvent.type(idle, '1.1500')
    expect(screen.queryByRole('alert')).toBeNull()
    await userEvent.click(save)
    expect(api.updateAdminBrowserProfile).toHaveBeenCalledExactlyOnceWith(sampleProfile.id, {
      disableDevtools: false, idleReleaseSeconds: 69,
    })
  })

  it('keeps an edit back to the original duration during save and retries only a failed readback', async () => {
    const saved = Promise.withResolvers<{ profile: api.AdminBrowserProfile }>()
    const { idle, save } = await openPolicy({ ...sampleProfile, idleReleaseSeconds: 61 })
    const update = vi.mocked(api.updateAdminBrowserProfile).mockReturnValueOnce(saved.promise)
    await userEvent.clear(idle)
    await userEvent.type(idle, '1.5')
    await userEvent.click(save)
    expect(update).toHaveBeenCalledExactlyOnceWith(sampleProfile.id, { idleReleaseSeconds: 90 })
    await userEvent.clear(idle)
    await userEvent.type(idle, '1:01')
    const profile = { ...sampleProfile, idleReleaseSeconds: 90 }
    vi.mocked(api.getAdminBrowserProfileDetail).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(detail(profile))
    await act(async () => { saved.resolve({ profile }) })
    expect(save.disabled).toBe(true)
    await userEvent.click(screen.getByRole('button', { name: '重试读取身份' }))
    expect(update).toHaveBeenCalledOnce()
    expect(idle.value).toBe('1:01')
    await userEvent.click(save)
    expect(update).toHaveBeenNthCalledWith(2, sampleProfile.id, { idleReleaseSeconds: 61 })
  })

  it('shows invalid input inside the creation dialog and submits minutes and seconds without rounding', async () => {
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '新建系统身份' }))
    const dialog = within(screen.getByRole('dialog'))
    await userEvent.type(dialog.getByLabelText('身份名称'), 'Test')
    const idle = dialog.getByLabelText<HTMLInputElement>(/空闲自动释放/)
    expect(idle.value).toBe('30')
    const create = dialog.getByRole('button', { name: '创建身份' })
    await userEvent.clear(idle)
    await userEvent.click(create)
    expect(api.createAdminBrowserProfile).not.toHaveBeenCalled()
    expect(dialog.getByRole('alert').textContent).toContain('整秒')
    await userEvent.type(idle, '1439:59')
    expect(dialog.queryByRole('alert')).toBeNull()
    await userEvent.click(create)
    expect(api.createAdminBrowserProfile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ idleReleaseSeconds: 86399 }))
  })

  it('keeps partially typed decimals and line breaks through acknowledgement and readback', async () => {
    const profile = { ...sampleProfile, idleReleaseSeconds: 60 }
    const { idle, save } = await openPolicy(profile)
    const saved = Promise.withResolvers<{ profile: api.AdminBrowserProfile }>()
    const readBack = Promise.withResolvers<Detail>()
    const update = vi.mocked(api.updateAdminBrowserProfile).mockReturnValueOnce(saved.promise)
    vi.mocked(api.getAdminBrowserProfileDetail).mockReturnValueOnce(readBack.promise)
    await userEvent.click(screen.getByRole('checkbox', { name: /禁用 DevTools/ }))
    await userEvent.click(save)
    await userEvent.type(idle, '.')
    const latest = { ...profile, policy: { ...profile.policy, disableDevtools: false } }
    await act(async () => { saved.resolve({ profile: latest }) })
    expect(idle.value).toBe('1.')
    await userEvent.type(idle, '5')
    const denied = screen.getByRole<HTMLTextAreaElement>('textbox', { name: /拦截 URL 规则/ })
    await userEvent.type(denied, '{enter}')
    await act(async () => { readBack.resolve(detail(latest)) })
    expect(denied.value).toBe('myaccount.google.com/security*\n')
    await userEvent.type(denied, 'next.test')
    await userEvent.click(save)
    expect(update).toHaveBeenNthCalledWith(2, sampleProfile.id, {
      idleReleaseSeconds: 90, deniedUrlPatterns: ['myaccount.google.com/security*', 'next.test'],
    })
  })

  it('reads the policy after a lost response and keeps an explicit reversal until saving again', async () => {
    const { idle, save } = await openPolicy()
    const pending = Promise.withResolvers<{ profile: api.AdminBrowserProfile }>()
    const update = vi.mocked(api.updateAdminBrowserProfile).mockReturnValueOnce(pending.promise)
    const check = screen.getByRole<HTMLInputElement>('checkbox', { name: /禁用 DevTools/ })
    await userEvent.click(check)
    await userEvent.click(save)
    await userEvent.click(check)
    const committed = { ...sampleProfile, policy: { ...sampleProfile.policy, disableDevtools: false } }
    const read = vi.mocked(api.getAdminBrowserProfileDetail).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(detail(committed))
    await act(async () => { pending.reject(new TypeError('response lost')) })
    expect(read).toHaveBeenCalledTimes(2)
    expect(save.disabled).toBe(true)
    await userEvent.click(screen.getByRole('button', { name: '重试读取身份' }))
    expect(update).toHaveBeenCalledExactlyOnceWith(sampleProfile.id, { disableDevtools: false })
    expect(check.checked).toBe(true)
    await userEvent.clear(idle)
    await userEvent.type(idle, '2')
    await userEvent.click(save)
    expect(update).toHaveBeenNthCalledWith(2, sampleProfile.id, { disableDevtools: true, idleReleaseSeconds: 120 })
  })

  it.each(['1:30', '1.50'])('takes a newer duration after reverting an unrelated edit to %s during a write', async raw => {
    const { idle, save } = await openPolicy({ ...sampleProfile, idleReleaseSeconds: 90 })
    const pending = Promise.withResolvers<{ profile: api.AdminBrowserProfile }>()
    const update = vi.mocked(api.updateAdminBrowserProfile).mockReturnValueOnce(pending.promise)
    await userEvent.click(screen.getByRole('checkbox', { name: /禁用 DevTools/ }))
    await userEvent.click(save)
    await userEvent.clear(idle)
    await userEvent.type(idle, '2')
    await userEvent.clear(idle)
    await userEvent.type(idle, raw)
    const profile = { ...sampleProfile, idleReleaseSeconds: 61, policy: { ...sampleProfile.policy, disableDevtools: false } }
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail(profile))
    await act(async () => { pending.resolve({ profile: { ...profile, idleReleaseSeconds: 90 } }) })
    expect(idle.value).toBe('1:01')
    expect(save.disabled).toBe(true)
    await userEvent.clear(screen.getByLabelText(/拦截 URL 规则/))
    await userEvent.click(save)
    expect(update).toHaveBeenNthCalledWith(2, sampleProfile.id, { deniedUrlPatterns: [] })
  })

  it('keeps a reversal when the first read after a lost response precedes the commit', async () => {
    const { save } = await openPolicy()
    const pending = Promise.withResolvers<{ profile: api.AdminBrowserProfile }>()
    const update = vi.mocked(api.updateAdminBrowserProfile).mockReturnValueOnce(pending.promise)
    const check = screen.getByRole<HTMLInputElement>('checkbox', { name: /禁用 DevTools/ })
    await userEvent.click(check)
    await userEvent.click(save)
    await userEvent.click(check)
    await act(async () => { pending.reject(new TypeError('response lost')) })
    expect(save.disabled).toBe(true)
    expect(screen.getByRole('alert').textContent).toContain('无法确认安全策略')
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail({
      ...sampleProfile, policy: { ...sampleProfile.policy, disableDevtools: false },
    }))
    await userEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(update).toHaveBeenCalledOnce()
    expect(check.checked).toBe(true)
    await userEvent.click(save)
    expect(update).toHaveBeenNthCalledWith(2, sampleProfile.id, { disableDevtools: true })
    expect(screen.getByRole('status').textContent).toBe('已保存安全策略')
  })

  it.each([
    [400, 'invalid-request'], [409, 'profile-unavailable'], [503, 'browser-profiles-disabled'],
  ] as const)('does not pin a reverted duration after a rejected write (%i %s)', async (status, code) => {
    const profile = { ...sampleProfile, idleReleaseSeconds: 90 }
    const { idle, save } = await openPolicy(profile)
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValue(detail(profile))
    const update = vi.mocked(api.updateAdminBrowserProfile).mockRejectedValueOnce(new api.AdminRequestError(status, 'Rejected', code))
    await userEvent.clear(idle)
    await userEvent.type(idle, '3')
    await userEvent.click(save)
    expect(screen.getByRole('alert').textContent).toBe('Rejected')
    await userEvent.clear(idle)
    await userEvent.type(idle, '1:30')
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail({ ...profile, idleReleaseSeconds: 61 }))
    await userEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(idle.value).toBe('1:01')
    await userEvent.click(screen.getByRole('checkbox', { name: /禁用 DevTools/ }))
    await userEvent.click(save)
    expect(update).toHaveBeenNthCalledWith(2, sampleProfile.id, { disableDevtools: false })
  })

  it('treats a server error after a policy commit as unconfirmed and reads without replaying', async () => {
    const { idle, save } = await openPolicy()
    const update = vi.mocked(api.updateAdminBrowserProfile).mockRejectedValueOnce(new api.AdminRequestError(500, 'internal error'))
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail({ ...sampleProfile, idleReleaseSeconds: 90 }))
    await userEvent.clear(idle)
    await userEvent.type(idle, '1:30')
    await userEvent.click(save)
    expect(screen.getByRole('alert').textContent).toContain('无法确认安全策略')
    expect(api.getAdminBrowserProfileDetail).toHaveBeenCalledTimes(2)
    expect(save.disabled).toBe(true)
    expect(update).toHaveBeenCalledExactlyOnceWith(sampleProfile.id, { idleReleaseSeconds: 90 })
  })

  it('explains invalid durations in English and starts a fresh duration after successful creation', async () => {
    vi.stubGlobal('localStorage', { getItem: () => 'en' })
    render(<BrowserProfilesPage />)
    const open = await screen.findByRole('button', { name: 'New System Profile' })
    await userEvent.click(open)
    const dialog = within(screen.getByRole('dialog'))
    await userEvent.type(dialog.getByLabelText('Display name'), 'Test')
    const idle = dialog.getByLabelText('Idle auto-release')
    await userEvent.clear(idle)
    expect(dialog.getByRole('alert').textContent).toContain('whole number of seconds')
    await userEvent.type(idle, '1.5')
    await userEvent.click(dialog.getByRole('button', { name: 'Create Profile' }))
    expect(api.createAdminBrowserProfile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ idleReleaseSeconds: 90 }))
    await userEvent.click(open)
    expect(within(screen.getByRole('dialog')).getByLabelText<HTMLInputElement>('Idle auto-release').value).toBe('30')
  })

  it('preserves edits made during a policy save and ignores its readback after a newer refresh', async () => {
    const saved = Promise.withResolvers<{ profile: api.AdminBrowserProfile }>()
    const readBack = Promise.withResolvers<Detail>()
    vi.mocked(api.updateAdminBrowserProfile).mockReturnValueOnce(saved.promise)
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(screen.getByRole('tab', { name: '安全策略' }))
    const denied = screen.getByRole<HTMLTextAreaElement>('textbox', { name: /拦截 URL 规则/ })
    await userEvent.clear(denied)
    await userEvent.type(denied, 'first.test')
    await userEvent.click(screen.getByRole('button', { name: '保存安全策略' }))
    await userEvent.type(denied, '{enter}next.test')
    const profile = { ...sampleProfile, policy: { ...sampleProfile.policy, deniedUrlPatterns: ['first.test'] } }
    vi.mocked(api.getAdminBrowserProfileDetail).mockReturnValueOnce(readBack.promise)
      .mockResolvedValueOnce(detail({ ...profile, displayName: '最新版本' }))
    await act(async () => { saved.resolve({ profile }) })
    expect(api.updateAdminBrowserProfile).toHaveBeenCalledExactlyOnceWith(sampleProfile.id, {
      deniedUrlPatterns: ['first.test'],
    })
    await userEvent.click(screen.getByRole('button', { name: '刷新' }))
    await act(async () => { readBack.resolve(detail(profile)) })
    expect(screen.getByRole('heading', { name: '最新版本' })).toBeTruthy()
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: /拦截 URL 规则/ }).value).toBe('first.test\nnext.test')
    expect(api.getAdminBrowserProfileDetail).toHaveBeenCalledTimes(3)
  })

  it('rebases untouched proxy and policy fields on the latest detail while keeping edited fields', async () => {
    const direct = { ...sampleProfile.fingerprint }
    delete direct.proxyServer
    const updated = {
      ...sampleProfile, idleReleaseSeconds: 900,
      policy: { ...sampleProfile.policy, disableDevtools: false, allowedDomains: ['current.test'] },
    }
    vi.mocked(api.getAdminBrowserProfileDetail)
      .mockResolvedValueOnce(detail({ ...sampleProfile, fingerprint: direct }))
      .mockResolvedValue(detail(updated))
    vi.mocked(api.updateAdminBrowserProfile).mockResolvedValue({ profile: updated })
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(screen.getByRole('button', { name: '编辑指纹' }))
    await userEvent.type(screen.getByRole('textbox', { name: '语言 (locale)' }), '-draft')
    await userEvent.click(screen.getByRole('tab', { name: '安全策略' }))
    const denied = screen.getByRole('textbox', { name: /拦截 URL 规则/ })
    await userEvent.clear(denied)
    await userEvent.type(denied, 'draft.test')
    await userEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /禁用 DevTools/ }).checked).toBe(false)
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: /空闲自动释放/ }).value).toBe('15')
    await userEvent.selectOptions(screen.getByLabelText('URL 过滤模式'), 'allowlist')
    expect(screen.getByLabelText<HTMLTextAreaElement>(/允许访问的域名/).value).toBe('current.test')
    await userEvent.selectOptions(screen.getByLabelText('URL 过滤模式'), 'denylist')
    await userEvent.click(screen.getByRole('button', { name: '保存安全策略' }))
    expect(api.updateAdminBrowserProfile).toHaveBeenCalledExactlyOnceWith(sampleProfile.id, {
      deniedUrlPatterns: ['draft.test'],
    })
    await userEvent.click(screen.getByRole('tab', { name: '概览与明文指纹' }))
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: /独立代理地址/ }).value).toBe(sampleProfile.fingerprint.proxyServer)
    await userEvent.click(screen.getByRole('button', { name: '保存指纹' }))
    const fingerprint = vi.mocked(api.updateAdminBrowserProfile).mock.calls[1]![1].fingerprint
    expect(fingerprint?.locale).toBe('zh-CN-draft')
    expect(fingerprint).not.toHaveProperty('proxyServer')
  })

  it('uses the returned proxy display after saving while retaining edits made during the save', async () => {
    const save = Promise.withResolvers<{ profile: api.AdminBrowserProfile }>()
    const update = vi.mocked(api.updateAdminBrowserProfile).mockReturnValueOnce(save.promise)
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(screen.getByRole('button', { name: '编辑指纹' }))
    const proxy = screen.getByRole('textbox', { name: /独立代理地址/ })
    const input = 'http://operator:placeholder@proxy.test:8080'
    await userEvent.clear(proxy)
    await userEvent.type(proxy, input)
    await userEvent.click(screen.getByRole('button', { name: '保存指纹' }))
    expect(update.mock.calls[0]![1].fingerprint?.proxyServer === input).toBe(true)
    const cancel = screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' })
    expect(cancel.disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '编辑指纹' }).disabled).toBe(true)
    await userEvent.click(cancel)
    await userEvent.type(screen.getByRole('textbox', { name: '语言 (locale)' }), '-next')
    const fingerprint = { ...sampleProfile.fingerprint, proxyServer: 'http://proxy.test:8080' }
    await act(async () => { save.resolve({ profile: { ...sampleProfile, fingerprint } }) })
    expect(cancel.disabled).toBe(false)
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: /独立代理地址/ }).value).toBe(fingerprint.proxyServer)
    await userEvent.click(screen.getByRole('button', { name: '保存指纹' }))
    expect(update.mock.calls[1]![1].fingerprint?.locale).toBe('zh-CN-next')
    expect(update.mock.calls[1]![1].fingerprint).not.toHaveProperty('proxyServer')
  })

  describe('proxy checks in fingerprint drafts', () => {
    const align = { name: '一键按出口地区对齐时区与语言' }
    const input = (label: RegExp) => screen.getByRole<HTMLInputElement>('textbox', { name: label })
    const change = (label: RegExp, value: string) => fireEvent.change(input(label), { target: { value } })
    const proxy = (value: string) => change(/独立代理地址/, value)
    const click = (name: string) => userEvent.click(screen.getByRole('button', { name }))
    const check = () => click('体检出口 IP 与机房风险')
    const time = /时区 \(timezoneId\)/
    const locale = /语言 \(locale\)/

    async function openEditor(create = false) {
      render(<BrowserProfilesPage />)
      await screen.findByText(sampleProfile.displayName)
      if (create) {
        await click('新建系统身份')
        change(/身份名称/, 'Draft')
      } else {
        await click('管理详情')
        await click('编辑指纹')
      }
    }

    it.each(['direct', 'stored'])('uses the refreshed proxy after a whitespace-only edit to a %s address', async kind => {
      const initial = { ...sampleProfile.fingerprint }
      if (kind === 'direct') delete initial.proxyServer
      const fingerprint = { ...initial, proxyServer: 'http://new.invalid:8080' }
      vi.mocked(api.getAdminBrowserProfileDetail)
        .mockResolvedValueOnce(detail({ ...sampleProfile, fingerprint: initial }))
        .mockResolvedValueOnce(detail({ ...sampleProfile, fingerprint }))
      await openEditor()
      proxy(' ' + (initial.proxyServer ?? '') + ' ')
      await click('刷新')
      expect(input(/独立代理地址/).value).toBe(fingerprint.proxyServer)
      change(locale, 'de-DE')
      await click('保存指纹')
      const patch = vi.mocked(api.updateAdminBrowserProfile).mock.calls[0]![1].fingerprint
      expect(patch?.locale).toBe('de-DE')
      expect(patch).not.toHaveProperty('proxyServer')
    })

    it.each(['direct', 'stored'])('follows later updates once the server matches a %s draft', async kind => {
      await openEditor()
      const matched = { ...sampleProfile.fingerprint }
      if (kind === 'direct') delete matched.proxyServer
      else matched.proxyServer = 'http://draft.invalid:8080'
      proxy(matched.proxyServer ?? '')
      change(locale, 'de-DE')
      const latest = { ...matched, proxyServer: 'http://latest.invalid:8080' }
      vi.mocked(api.getAdminBrowserProfileDetail)
        .mockResolvedValueOnce(detail({ ...sampleProfile, fingerprint: matched }))
        .mockResolvedValueOnce(detail({ ...sampleProfile, fingerprint: latest }))
      await click('刷新')
      expect(input(/独立代理地址/).value).toBe(matched.proxyServer ?? '')
      await click('刷新')
      expect(input(/独立代理地址/).value).toBe(latest.proxyServer)
      await click('保存指纹')
      const patch = vi.mocked(api.updateAdminBrowserProfile).mock.calls[0]![1].fingerprint
      expect(patch?.locale).toBe('de-DE')
      expect(patch).not.toHaveProperty('proxyServer')
    })

    it('retires the check on a space but keeps the typed text while the saved address is stable', async () => {
      await openEditor()
      await check()
      await click(align.name)
      const padded = sampleProfile.fingerprint.proxyServer + ' '
      proxy(padded)
      expect(screen.queryByRole('button', align)).toBeNull()
      expect(input(time).value).toBe('Asia/Shanghai')
      await click('刷新')
      expect(input(/独立代理地址/).value).toBe(padded)
      await check()
      expect(api.checkAdminBrowserProfileProxy).toHaveBeenCalledTimes(2)
      expect(api.checkAdminBrowserProxy).not.toHaveBeenCalled()
    })

    it.each(['space', 'username', 'password', 'clear'] as const)('reconciles a pending proxy save with a later edit (%s)', async kind => {
      const save = Promise.withResolvers<{ profile: api.AdminBrowserProfile }>()
      const update = vi.mocked(api.updateAdminBrowserProfile).mockReturnValueOnce(save.promise)
      const submitted = 'http://first:placeholder@proxy.test:8080'
      const next = {
        space: submitted + ' ',
        username: 'http://second:placeholder@proxy.test:8080',
        password: 'http://first:changed@proxy.test:8080',
        clear: '',
      }[kind]
      const fingerprint = { ...sampleProfile.fingerprint, proxyServer: 'http://proxy.test:8080' }
      await openEditor()
      proxy(' ' + submitted)
      await click('保存指纹')
      expect(update.mock.calls[0]![1].fingerprint?.proxyServer === submitted).toBe(true)
      proxy(next)
      change(locale, 'de-DE')
      await act(async () => { save.resolve({ profile: { ...sampleProfile, fingerprint } }) })
      const expected = kind === 'space' ? fingerprint.proxyServer : next
      expect(input(/独立代理地址/).value === expected).toBe(true)
      await click('保存指纹')
      const patch = update.mock.calls[1]![1].fingerprint
      expect(patch?.locale).toBe('de-DE')
      if (kind === 'space') expect(patch).not.toHaveProperty('proxyServer')
      else expect(patch?.proxyServer === (next || null)).toBe(true)
    })

    it('checks a changed proxy temporarily, keeps saved history separate and saves the aligned draft', async () => {
      await openEditor()
      const raw = 'http://operator:placeholder@127.0.0.1:7901'
      proxy(' ' + raw + ' ')
      await check()
      expect(api.checkAdminBrowserProxy).toHaveBeenCalledExactlyOnceWith(raw)
      expect(api.checkAdminBrowserProfileProxy).not.toHaveBeenCalled()
      const card = screen.getByTestId('detail-proxy-risk-card')
      expect(card.textContent).toContain(sampleProfile.lastExitIp)
      expect(card.textContent).toContain('GitHub 备号')
      expect(card.textContent).not.toContain('placeholder')
      const draft = within(card).getByTestId('draft-proxy-check')
      expect(draft.textContent).toContain(temporaryExit.exitIp)
      expect(draft.textContent).not.toContain('OVH')
      await click(align.name)
      await click('保存指纹')
      expect(vi.mocked(api.updateAdminBrowserProfile).mock.calls[0]![1].fingerprint).toMatchObject({
        proxyServer: raw, timezoneId: 'America/New_York', locale: 'en-US',
      })
      expect(screen.queryByRole('button', align)).toBeNull()
    })

    it('uses the saved credentials by ID and omits the unmodified proxy on save', async () => {
      await openEditor()
      await check()
      expect(api.checkAdminBrowserProfileProxy).toHaveBeenCalledExactlyOnceWith(sampleProfile.id)
      expect(api.checkAdminBrowserProxy).not.toHaveBeenCalled()
      await click(align.name)
      await click('保存指纹')
      const payload = vi.mocked(api.updateAdminBrowserProfile).mock.calls[0]![1].fingerprint
      expect(payload).toMatchObject({ timezoneId: 'Europe/Paris', locale: 'fr-FR' })
      expect(payload).not.toHaveProperty('proxyServer')
    })

    it('checks and saves direct access after clearing a stored proxy and preserves an unsuggested locale', async () => {
      vi.mocked(api.checkAdminBrowserProxy).mockResolvedValueOnce({ check: { ...temporaryExit, proxyServer: null, suggestedLocale: null } })
      await openEditor()
      proxy('')
      change(locale, 'fr-CA')
      await check()
      expect(api.checkAdminBrowserProxy).toHaveBeenCalledExactlyOnceWith(null)
      expect(api.checkAdminBrowserProfileProxy).not.toHaveBeenCalled()
      await click(align.name)
      await click('保存指纹')
      expect(vi.mocked(api.updateAdminBrowserProfile).mock.calls[0]![1].fingerprint).toMatchObject({
        proxyServer: null, timezoneId: 'America/New_York', locale: 'fr-CA',
      })
    })

    it.each([true, false])('withdraws only untouched suggestions on a credential change (create=%s)', async create => {
      await openEditor(create)
      const next = 'http://b:placeholder@127.0.0.1:7901'
      proxy('http://a:placeholder@127.0.0.1:7901')
      change(time, 'Asia/Tokyo')
      await check()
      await click(align.name)
      expect(input(time).value).toBe('America/New_York')
      change(locale, 'fr-CA')
      change(locale, 'en-US')
      change(/Chrome 主版本/, '137')
      proxy(next)
      expect(screen.queryByRole('button', align)).toBeNull()
      expect(input(time).value).toBe('Asia/Tokyo')
      expect(input(locale).value).toBe('en-US')
      await click(create ? '创建身份' : '保存指纹')
      const payload = create ? vi.mocked(api.createAdminBrowserProfile).mock.calls[0]![0] : vi.mocked(api.updateAdminBrowserProfile).mock.calls[0]![1]
      expect(payload.fingerprint).toMatchObject({ proxyServer: next, timezoneId: 'Asia/Tokyo', locale: 'en-US', chromeMajorVersion: '137' })
    })

    it.each(['resolve', 'reject'])('ignores a superseded check when the same URL is entered again (%s)', async completion => {
      const first = Promise.withResolvers<{ check: api.AdminProxyExitCheckResult }>()
      const second = Promise.withResolvers<{ check: api.AdminProxyExitCheckResult }>()
      const probe = vi.mocked(api.checkAdminBrowserProxy).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      await openEditor(true)
      proxy(temporaryExit.proxyServer!)
      await check()
      proxy('')
      proxy(temporaryExit.proxyServer!)
      await check()
      expect(probe).toHaveBeenCalledTimes(2)
      await act(async () => {
        if (completion === 'resolve') first.resolve({ check: { ...temporaryExit, exitIp: '192.0.2.41' } })
        else first.reject(new Error('old-proxy-error'))
      })
      expect(screen.queryByRole('button', align)).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByText('正在检测出口 IP 与 ASN…')).toBeTruthy()
      await act(async () => { second.resolve({ check: temporaryExit }) })
      expect(screen.getByText(/203\.0\.113\.55/)).toBeTruthy()
      expect(screen.queryByText(/192\.0\.2\.41/)).toBeNull()
      expect(screen.getByRole('button', align)).toBeTruthy()
    })

    it('retires a completed new-profile check on close and reports only the current failure in the dialog', async () => {
      await openEditor(true)
      proxy(temporaryExit.proxyServer!)
      change(locale, 'it-IT')
      await check()
      await click(align.name)
      await click('Cancel')
      await click('新建系统身份')
      expect(screen.queryByRole('button', align)).toBeNull()
      expect(input(locale).value).toBe('it-IT')
      expect(input(time).value).toBe('')
      await check()
      vi.mocked(api.checkAdminBrowserProxy).mockRejectedValueOnce(new Error('sensitive-url'))
      await check()
      expect(screen.queryByRole('button', align)).toBeNull()
      expect(within(screen.getByRole('dialog')).getByRole('alert').textContent).toContain('体检失败')
      expect(screen.queryByText(/sensitive-url/)).toBeNull()
    })

    it('retains the saved check receipt without offering it after editing back to the original address', async () => {
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof api.checkAdminBrowserProfileProxy>>>()
      vi.mocked(api.checkAdminBrowserProfileProxy).mockReturnValueOnce(pending.promise)
      await openEditor()
      await check()
      proxy(temporaryExit.proxyServer!)
      proxy(sampleProfile.fingerprint.proxyServer!)
      await act(async () => {
        pending.resolve({ check: savedExit, profile: { ...sampleProfile, lastExitIp: '192.0.2.91', lastProxyCheckedAt: savedExit.checkedAt }, collisions: [] })
      })
      expect(screen.getByTestId('detail-proxy-risk-card').textContent).toContain('192.0.2.91')
      expect(screen.queryByRole('button', align)).toBeNull()
    })

    it('drops a failed saved check after cancellation and hides the error detail on retry', async () => {
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof api.checkAdminBrowserProfileProxy>>>()
      vi.mocked(api.checkAdminBrowserProfileProxy).mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('sensitive-url'))
      await openEditor()
      await check()
      await click('Cancel')
      await act(async () => { pending.reject(new Error('obsolete')) })
      expect(screen.queryByRole('alert')).toBeNull()
      await check()
      expect(screen.getByRole('alert').textContent).toContain('体检失败')
      expect(screen.queryByText(/sensitive-url/)).toBeNull()
    })

    it('keeps temporary checks scoped to one identity when navigating to a matching draft', async () => {
      const first = Promise.withResolvers<{ check: api.AdminProxyExitCheckResult }>()
      vi.mocked(api.checkAdminBrowserProxy).mockReturnValueOnce(first.promise)
      vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail()).mockResolvedValueOnce(detail(secondProfile))
      const [one] = await showBothProfiles()
      await userEvent.click(one!)
      await click('编辑指纹')
      proxy(temporaryExit.proxyServer!)
      await check()
      expect(api.checkAdminBrowserProxy).toHaveBeenCalledOnce()
      await click('返回列表')
      await userEvent.click(screen.getAllByRole('button', { name: '管理详情' })[1]!)
      await click('编辑指纹')
      proxy(temporaryExit.proxyServer!)
      await check()
      await act(async () => { first.resolve({ check: { ...temporaryExit, exitIp: '192.0.2.101' } }) })
      expect(screen.queryByText(/192\.0\.2\.101/)).toBeNull()
      expect(screen.getByText(/203\.0\.113\.55/)).toBeTruthy()
    })

    it.each(['receipt', 'refresh'])('retires saved suggestions on a new fingerprint revision with the same masked address (%s)', async when => {
      const fingerprint = { ...sampleProfile.fingerprint, lockedAt: '2026-12-26T00:16:00.000Z' }
      const profile = { ...sampleProfile, fingerprint, lastProxyCheckedAt: savedExit.checkedAt }
      await openEditor()
      change(locale, 'de-DE')
      if (when === 'receipt') {
        vi.mocked(api.checkAdminBrowserProfileProxy).mockResolvedValueOnce({ profile, check: savedExit, collisions: [] })
        await check()
      } else {
        await check()
        await click(align.name)
        expect(input(time).value).toBe('Europe/Paris')
        vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail(profile))
        await click('刷新')
      }
      expect(screen.queryByRole('button', align)).toBeNull()
      expect(input(time).value).toBe('Asia/Shanghai')
      expect(input(locale).value).toBe('de-DE')
      await click('保存指纹')
      expect(vi.mocked(api.updateAdminBrowserProfile).mock.calls[0]![1].fingerprint).not.toHaveProperty('proxyServer')
    })

    it('saves without awaiting a temporary check and drops its late response', async () => {
      const probe = Promise.withResolvers<{ check: api.AdminProxyExitCheckResult }>()
      vi.mocked(api.checkAdminBrowserProxy).mockReturnValueOnce(probe.promise)
      const fingerprint = { ...sampleProfile.fingerprint, proxyServer: temporaryExit.proxyServer! }
      vi.mocked(api.updateAdminBrowserProfile).mockResolvedValueOnce({ profile: { ...sampleProfile, fingerprint } })
      await openEditor()
      proxy(temporaryExit.proxyServer!)
      await check()
      await click('保存指纹')
      expect(vi.mocked(api.updateAdminBrowserProfile).mock.calls[0]![1].fingerprint).toMatchObject({
        proxyServer: temporaryExit.proxyServer, timezoneId: 'Asia/Shanghai', locale: 'zh-CN',
      })
      await act(async () => { probe.resolve({ check: temporaryExit }) })
      expect(screen.queryByRole('button', align)).toBeNull()
      expect(screen.queryByText(/203\.0\.113\.55/)).toBeNull()
    })

    it('keeps a temporary check across unrelated reads and retires it when the address becomes the saved proxy', async () => {
      await openEditor()
      proxy(temporaryExit.proxyServer!)
      await check()
      await click(align.name)
      await click('刷新')
      expect(input(time).value).toBe('America/New_York')
      const fingerprint = { ...sampleProfile.fingerprint, proxyServer: temporaryExit.proxyServer! }
      vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail({ ...sampleProfile, fingerprint }))
      await click('刷新')
      expect(screen.queryByRole('button', align)).toBeNull()
      expect(input(time).value).toBe('Asia/Shanghai')
      await click('刷新')
      expect(screen.queryByRole('button', align)).toBeNull()
    })

    it('ignores a late failure after reopening the create dialog and checking a direct connection', async () => {
      const first = Promise.withResolvers<{ check: api.AdminProxyExitCheckResult }>()
      vi.mocked(api.checkAdminBrowserProxy).mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ check: { ...temporaryExit, proxyServer: null } })
      await openEditor(true)
      await check()
      await click('Cancel')
      await click('新建系统身份')
      await check()
      await act(async () => { first.reject(new Error('obsolete')) })
      expect(api.checkAdminBrowserProxy).toHaveBeenNthCalledWith(2, null)
      expect(screen.queryByRole('alert')).toBeNull()
      await click(align.name)
      expect(input(time).value).toBe('America/New_York')
    })

    it('rejects a response for another proxy even if the request has not been superseded', async () => {
      await openEditor(true)
      proxy('http://other.invalid:9000')
      await check()
      expect(screen.queryByRole('button', align)).toBeNull()
      expect(screen.getByRole('alert').textContent).toContain('体检失败')
    })

    it.each([true, false])('restores the latest fields under an alignment after refresh (temporary=%s)', async temporary => {
      await openEditor()
      if (temporary) proxy(temporaryExit.proxyServer!)
      await check()
      await click(align.name)
      const lockedAt = temporary ? '2026-12-26T00:16:00.000Z' : sampleProfile.fingerprint.lockedAt
      const fingerprint = { ...sampleProfile.fingerprint, locale: 'es-ES', timezoneId: 'Europe/Madrid', lockedAt }
      vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail({ ...sampleProfile, fingerprint, lastProxyCheckedAt: savedExit.checkedAt }))
      await click('刷新')
      expect(input(time).value).toBe(temporary ? 'America/New_York' : 'Europe/Paris')
      proxy(temporary ? '' : temporaryExit.proxyServer!)
      expect(input(time).value).toBe('Europe/Madrid')
      expect(input(locale).value).toBe('es-ES')
    })

    it('sends the previous saved values for blank fields withdrawn during an aligned save', async () => {
      const save = Promise.withResolvers<{ profile: api.AdminBrowserProfile }>()
      const update = vi.mocked(api.updateAdminBrowserProfile).mockReturnValueOnce(save.promise)
      await openEditor()
      change(time, '')
      change(locale, '  ')
      await check()
      await click(align.name)
      await click('保存指纹')
      expect(update.mock.calls[0]![1].fingerprint).toMatchObject({ timezoneId: 'Europe/Paris', locale: 'fr-FR' })
      proxy(temporaryExit.proxyServer!)
      const fingerprint = { ...sampleProfile.fingerprint, locale: 'fr-FR', timezoneId: 'Europe/Paris', lockedAt: '2026-12-26T00:16:00.000Z' }
      await act(async () => { save.resolve({ profile: { ...sampleProfile, fingerprint } }) })
      await click('保存指纹')
      expect(update.mock.calls[1]![1].fingerprint).toMatchObject({
        proxyServer: temporaryExit.proxyServer, timezoneId: 'Asia/Shanghai', locale: 'zh-CN',
      })
    })

    it.each([true, false])('keeps edits during an aligned save and retires the check (new proxy=%s)', async switchProxy => {
      const save = Promise.withResolvers<{ profile: api.AdminBrowserProfile }>()
      const update = vi.mocked(api.updateAdminBrowserProfile).mockReturnValueOnce(save.promise)
      await openEditor()
      await check()
      await click(align.name)
      await click('保存指纹')
      if (switchProxy) proxy(temporaryExit.proxyServer!)
      change(locale, 'de-DE')
      const fingerprint = { ...sampleProfile.fingerprint, locale: 'fr-FR', timezoneId: 'Europe/Paris' }
      await act(async () => { save.resolve({ profile: { ...sampleProfile, fingerprint } }) })
      expect(screen.queryByRole('button', align)).toBeNull()
      await click('保存指纹')
      expect(update.mock.calls[1]![1].fingerprint).toMatchObject({
        locale: 'de-DE', timezoneId: switchProxy ? 'Asia/Shanghai' : 'Europe/Paris',
      })
    })
  })

  it.each(['address', 'check time'])('retires old exit suggestions after a change to the proxy %s', async field => {
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(screen.getByRole('button', { name: '体检出口 IP 与机房风险' }))
    const align = { name: '一键按出口地区对齐时区与语言' }
    expect(screen.getByRole('button', align)).toBeTruthy()
    const profile = field === 'address'
      ? { ...sampleProfile, lastProxyCheckedAt: '2026-12-26T00:15:00.000Z', fingerprint: { ...sampleProfile.fingerprint, proxyServer: 'http://other.test' } }
      : { ...sampleProfile, lastProxyCheckedAt: '2026-12-26T00:30:00.000Z', lastExitIp: '192.0.2.42' }
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail(profile))
    await userEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(screen.queryByRole('button', align)).toBeNull()
    expect(screen.getByTestId('detail-proxy-risk-card').textContent).toContain(profile.lastExitIp)
    expect(api.checkAdminBrowserProfileProxy).toHaveBeenCalledOnce()
  })

  it('does not repeat a force release against stale occupancy when the readback fails', async () => {
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail({ ...sampleProfile, activeLease: maintenanceLease }))
      .mockRejectedValueOnce(new Error('offline'))
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(screen.getByRole('button', { name: '强制释放占用' }))
    expect(screen.getByText('已强制释放当前占用')).toBeTruthy()
    const stale = screen.getByRole<HTMLButtonElement>('button', { name: '强制释放占用' })
    expect(stale.disabled).toBe(true)
    await userEvent.click(stale)
    await userEvent.click(screen.getByRole('button', { name: '重试读取身份' }))
    expect(screen.queryByRole('button', { name: '强制释放占用' })).toBeNull()
    expect(api.forceReleaseAdminBrowserProfile).toHaveBeenCalledOnce()
  })

  it('requires an occupancy read before another force release when the acknowledgement is lost', async () => {
    const successor = { ...maintenanceLease, id: 'next', actorUsername: 'next-user', holderKind: 'session' as const }
    vi.mocked(api.getAdminBrowserProfileDetail)
      .mockResolvedValueOnce(detail({ ...sampleProfile, activeLease: maintenanceLease }))
      .mockResolvedValueOnce(detail({ ...sampleProfile, activeLease: successor }))
    vi.mocked(api.forceReleaseAdminBrowserProfile).mockRejectedValueOnce(new TypeError('response lost'))
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    const release = screen.getByRole<HTMLButtonElement>('button', { name: '强制释放占用' })
    await userEvent.click(release)
    expect(release.disabled).toBe(true)
    expect(screen.getByRole('alert').textContent).toContain('无法确认强制释放结果')
    expect(screen.queryByText('已强制释放当前占用')).toBeNull()
    await userEvent.click(release)
    expect(api.getAdminBrowserProfileDetail).toHaveBeenCalledOnce()
    await userEvent.click(screen.getByRole('button', { name: '重试读取身份' }))
    expect(screen.getByText('人工使用中')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(api.forceReleaseAdminBrowserProfile).toHaveBeenCalledOnce()
  })

  it('displays the acknowledged status even if reading the rest of the profile fails', async () => {
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    vi.mocked(api.updateAdminBrowserProfile).mockResolvedValueOnce({ profile: { ...sampleProfile, status: 'disabled' } })
    vi.mocked(api.getAdminBrowserProfileDetail).mockRejectedValueOnce(new Error('offline'))
    await userEvent.click(screen.getByRole('button', { name: '停用身份' }))
    expect(screen.getByRole('button', { name: '启用身份' })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('详情')
    expect(api.updateAdminBrowserProfile).toHaveBeenCalledOnce()
  })

  it('keeps personal profiles independent of both organization grant directories', async () => {
    vi.mocked(api.getAdminBrowserProfileDetail).mockResolvedValueOnce(detail({ ...sampleProfile, scope: 'user' }))
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(screen.getByRole('tab', { name: /Runtime 授权/ }))
    expect(screen.queryByRole('button', { name: '添加授权' })).toBeNull()
    expect(api.listUsers).not.toHaveBeenCalled()
    expect(api.listProjects).not.toHaveBeenCalled()
  })

  it('keeps the current maintenance target until acknowledgement and restores navigation on failure', async () => {
    const pending = Promise.withResolvers<api.AdminMaintenanceSessionResponse>()
    vi.mocked(api.startAdminBrowserMaintenanceSession).mockReturnValueOnce(pending.promise)
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    const back = screen.getByRole<HTMLButtonElement>('button', { name: '返回列表' })
    const start = screen.getByRole('button', { name: '打开维护登录窗口' })
    await userEvent.click(start)
    expect(back.disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '新建系统身份' }).disabled).toBe(true)
    await userEvent.click(start)
    await userEvent.click(screen.getByRole('button', { name: '刷新' }))
    await act(async () => { pending.reject(new Error('occupied')) })
    expect(back.disabled).toBe(false)
    expect(screen.getByRole('alert').textContent).toBe('occupied')
    expect(api.startAdminBrowserMaintenanceSession).toHaveBeenCalledOnce()
    expect(api.getAdminBrowserProfileDetail).toHaveBeenCalledOnce()
  })

  it('drops the first read on close and starts no readback after leaving during a write', async () => {
    const obsolete = Promise.withResolvers<Detail>()
    const write = Promise.withResolvers<{ profile: api.AdminBrowserProfile }>()
    const read = vi.mocked(api.getAdminBrowserProfileDetail).mockReturnValueOnce(obsolete.promise)
    vi.mocked(api.updateAdminBrowserProfile).mockReturnValueOnce(write.promise)
    const { unmount } = render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await userEvent.click(screen.getByRole('button', { name: '返回列表' }))
    await act(async () => { obsolete.reject(new Error('late')) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(read.mock.calls[0]![1]?.aborted).toBe(true)
    await userEvent.click(screen.getByRole('button', { name: '管理详情' }))
    await userEvent.click(screen.getByRole('button', { name: '停用身份' }))
    unmount()
    await act(async () => { write.resolve({ profile: { ...sampleProfile, status: 'disabled' } }) })
    expect(api.updateAdminBrowserProfile).toHaveBeenCalledExactlyOnceWith(sampleProfile.id, { status: 'disabled' })
    expect(read).toHaveBeenCalledTimes(2)
    expect(api.listAdminBrowserProfiles).toHaveBeenCalledOnce()
  })

  it('keeps the maintenance receipt on readback failure and only repeats the read', async () => {
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    vi.mocked(api.getAdminBrowserProfileDetail).mockRejectedValueOnce(new Error('readback unavailable'))
    await userEvent.click(screen.getByRole('button', { name: '打开维护登录窗口' }))
    const viewer = await screen.findByTestId('maintenance-vnc-viewer')
    expect(screen.getByRole('alert').textContent).toContain('详情')
    expect(viewer.closest('[inert]')).not.toBeNull()
    await userEvent.click(screen.getByRole('button', { name: '重试读取身份' }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByTestId('maintenance-vnc-viewer')).toBe(viewer)
    expect(viewer.closest('[inert]')).toBeNull()
    expect(api.startAdminBrowserMaintenanceSession).toHaveBeenCalledOnce()
    expect(api.getAdminBrowserProfileDetail).toHaveBeenCalledTimes(3)
    expect(api.forceReleaseAdminBrowserProfile).not.toHaveBeenCalled()
  })

  it('retires an outstanding action readback on close, even when the same profile reopens', async () => {
    const late = Promise.withResolvers<Detail>()
    render(<BrowserProfilesPage />)
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    const read = vi.mocked(api.getAdminBrowserProfileDetail).mockReturnValueOnce(late.promise)
    await userEvent.click(screen.getByRole('button', { name: '打开维护登录窗口' }))
    await screen.findByTestId('maintenance-vnc-viewer')
    await userEvent.click(screen.getByRole('button', { name: '返回列表' }))
    await userEvent.click(await screen.findByRole('button', { name: '管理详情' }))
    await act(async () => { late.resolve(detail({ ...sampleProfile, displayName: '过期回读' })) })
    expect(screen.queryByText('过期回读')).toBeNull()
    expect(screen.queryByTestId('maintenance-vnc-viewer')).toBeNull()
    expect(read.mock.calls[1]![1]?.aborted).toBe(true)
    expect(api.startAdminBrowserMaintenanceSession).toHaveBeenCalledOnce()
    expect(api.confirmAdminBrowserLogin).not.toHaveBeenCalled()
    expect(api.forceReleaseAdminBrowserProfile).not.toHaveBeenCalled()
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
    fireEvent.change(within(dialog).getByLabelText(/独立代理地址/), { target: { value: temporaryExit.proxyServer } })
    await userEvent.click(within(dialog).getByRole('button', { name: '体检出口 IP 与机房风险' }))
    expect(api.checkAdminBrowserProxy).toHaveBeenCalledExactlyOnceWith(temporaryExit.proxyServer)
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
      idleReleaseSeconds: 1800,
      fingerprint: expect.objectContaining({ proxyServer: temporaryExit.proxyServer, timezoneId: 'America/New_York', locale: 'en-US' }),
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
