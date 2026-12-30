import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { App } from './App.tsx'

vi.mock('./ComputerSelector.tsx', () => ({ ComputerSelectorProvider: ({ children }: { children: ReactNode }) => children }))
vi.mock('./pages/UsersPage.tsx', () => ({ UsersPage: () => <h1>用户页面</h1> }))
vi.mock('./pages/ProjectListPage.tsx', () => ({ ProjectListPage: () => <h1>项目页面</h1> }))
vi.mock('./pages/ProjectDetailPage.tsx', () => ({ ProjectDetailPage: () => <h1>项目详情页面</h1> }))
vi.mock('./pages/PluginsPage.tsx', () => ({ PluginsPage: () => <h1>插件页面</h1> }))
vi.mock('./pages/ModelsPage.tsx', () => ({ ModelsPage: () => <h1>模型页面</h1> }))
vi.mock('./pages/UsagePage.tsx', () => ({ UsagePage: () => <h1>用量页面</h1> }))
vi.mock('./pages/AuditPage.tsx', () => ({ AuditPage: () => <h1>审计页面</h1> }))
vi.mock('./pages/ArchivesPage.tsx', () => ({ ArchivesPage: () => <h1>归档页面</h1> }))
vi.mock('./pages/SessionSharesPage.tsx', () => ({ SessionSharesPage: () => <h1>会话分享页面</h1> }))
vi.mock('./pages/TerminalsPage.tsx', () => ({ TerminalsPage: () => <h1>终端页面</h1> }))
vi.mock('./pages/DesktopsPage.tsx', () => ({ DesktopsPage: () => <h1>桌面页面</h1> }))

describe('App', () => {
  const entry = { nodeId: '10000000-0000-4000-8000-000000000001', name: 'Center' }
  const nodeId = '61f22202-1c02-4a3c-8d34-f11222333444'
  const base = `/admin/computers/${nodeId}`
  const engineUrl = `/admin/api/browser-profiles/engine?dshNode=${nodeId}`
  const listUrl = `/admin/api/browser-profiles?dshNode=${nodeId}`

  beforeEach(() => {
    window.history.replaceState({}, '', '/admin/')
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/account/api/deployment/context') return Response.json({
        entry, mode: 'multi', revision: '1', primary: { ...entry, origin: 'https://primary.test' },
        scope: 'organization', role: 'primary', refreshAfterMs: 30000, legacyMigrationRequired: false,
      })
      if (url === engineUrl) return Response.json({
        enabled: true, nodeId, engine: { available: true, executablePath: '/usr/bin/chromium', hasXvfb: true },
        hostMountAllowedRoots: [], defaultDeniedUrlPatterns: [],
      })
      if (url === listUrl) return Response.json({ items: [], nodeId })
      throw new Error(`Unexpected Admin request ${url}`)
    }))
  })

  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('keeps every destination reachable through the desktop nav or compact mobile menu', async () => {
    render(<App />)
    expect(screen.getByTestId('admin-app')).toBeTruthy()
    const logoutForms = document.querySelectorAll('form[action="/logout"]')
    expect(logoutForms).toHaveLength(2)
    for (const form of logoutForms) expect(form.getAttribute('method')).toBe('post')
    expect(screen.getAllByRole('button', { name: '退出登录' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: '中文，切换为 English' }).map(button => button.textContent)).toEqual(['中', '中'])
    expect(screen.queryByText('管理中心')).toBeNull()
    expect(screen.getAllByText('COHARNESS')).toHaveLength(2)
    expect(screen.queryByText('DeepSeek Harness')).toBeNull()
    expect(screen.getAllByRole('navigation', { name: '管理导航' })).toHaveLength(2)
    expect(screen.getAllByRole('link', { name: '用户' })).toHaveLength(2)
    const [desktop, mobile] = screen.getAllByRole('navigation', { name: '管理导航' })
    expect(within(desktop!).getAllByRole('link')).toHaveLength(20)
    expect(within(mobile!).getAllByRole('link')).toHaveLength(5)
    expect(screen.getAllByRole('link', { name: '插件' })).toHaveLength(2)
    for (const name of ['外部用户', '下载记录', '下载与分享']) {
      expect(within(desktop!).getByRole('link', { name })).toBeTruthy()
    }
    expect(within(desktop!).getByRole('link', { name: '浏览器身份' })).toBeTruthy()
    expect(within(desktop!).getByRole('link', { name: '审计' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: '用户页面' })).toBeTruthy()
    await userEvent.click(screen.getAllByRole('link', { name: '项目' })[0]!)
    expect(await screen.findByRole('heading', { name: '项目页面' })).toBeTruthy()
    await userEvent.click(within(mobile!).getByRole('button', { name: '更多管理功能' }))
    const menu = within(screen.getByRole('dialog', { name: '更多管理功能' }))
    expect(menu.getAllByRole('link')).toHaveLength(15)
    expect(menu.getByRole('link', { name: '下载记录' }).getAttribute('href')).toContain('/file-downloads')
    expect(menu.getByRole('link', { name: '外部用户' }).getAttribute('href')).toContain('/external-users')
    expect(menu.getByRole('link', { name: '验证机' }).getAttribute('href')).toContain('/verification-hosts')
    expect(menu.queryByRole('button', { name: '中文，切换为 English' })).toBeNull()
    expect(document.documentElement.lang).toBe('zh')
    expect(menu.getByRole('link', { name: '桌面' })).toBeTruthy()
    expect(menu.getByRole('link', { name: '远程桌面' })).toBeTruthy()
    expect(menu.getByRole('link', { name: '审计' })).toBeTruthy()
    await userEvent.click(menu.getByRole('link', { name: '终端' }))
    expect(await screen.findByRole('heading', { name: '终端页面' })).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: '更多管理功能' })).toBeNull()
    expect(within(mobile!).getByRole('button', { name: '更多管理功能' }).classList.contains('active')).toBe(true)
  })

  it('mirrors the persisted language onto the document element and restores it on unmount', () => {
    const previousLang = document.documentElement.lang
    const storage = new Map<string, string>([['coharness-admin-language', 'en']])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) },
    })
    try {
      const view = render(<App />)
      expect(document.documentElement.lang).toBe('en')
      expect(screen.getAllByRole('button', { name: 'English, switch to Chinese' }).map(button => button.textContent)).toEqual(['EN', 'EN'])
      view.unmount()
      expect(document.documentElement.lang).toBe(previousLang)
    } finally {
      document.documentElement.lang = previousLang
    }
  })

  it('redirects /users to the users list', async () => {
    window.history.replaceState({}, '', '/admin/users')
    render(<App />)
    expect(await screen.findByRole('heading', { name: '用户页面' })).toBeTruthy()
    expect(window.location.pathname).toBe('/admin')
  })

  it('retains the selected computer across existing Admin navigation', async () => {
    window.history.replaceState({}, '', `${base}/`)
    render(<App />)
    const desktop = screen.getAllByRole('navigation', { name: '管理导航' })[0]!
    expect(within(desktop).getByRole('link', { name: '项目' }).getAttribute('href')).toBe(`${base}/projects`)
    await userEvent.click(within(desktop).getByRole('link', { name: '项目' }))
    expect(await screen.findByRole('heading', { name: '项目页面' })).toBeTruthy()
    expect(window.location.pathname).toBe(`${base}/projects`)
    expect(within(desktop).getByRole('link', { name: '用户' }).getAttribute('href')).toBe(`${base}`)
  })

  it('loads browser identities and engine status for the selected computer from the mobile menu', async () => {
    window.history.replaceState({}, '', `${base}/projects`)
    render(<App />)
    await userEvent.click(screen.getByRole('button', { name: '更多管理功能' }))
    const menu = within(screen.getByRole('dialog', { name: '更多管理功能' }))
    await userEvent.click(menu.getByRole('link', { name: '浏览器身份' }))
    expect(await screen.findByTestId('engine-status')).toBeTruthy()
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([
      '/account/api/deployment/context', engineUrl, listUrl,
    ]))
    expect(screen.getByText('暂无受管浏览器身份')).toBeTruthy()
    expect(window.location.pathname).toBe(`${base}/browser-profiles`)
    expect(screen.queryByRole('dialog', { name: '更多管理功能' })).toBeNull()
  })

  it('refuses an invalid computer address before mounting management pages', () => {
    window.history.replaceState({}, '', '/admin/computers/invalid/projects')
    render(<App />)
    expect(screen.getByRole('alert').textContent).toBe('电脑选择无效，请重新选择')
    expect(screen.getByRole('link', { name: '返回中心电脑' }).getAttribute('href')).toBe('/admin/')
    expect(screen.queryByRole('heading', { name: '项目页面' })).toBeNull()
  })
})
