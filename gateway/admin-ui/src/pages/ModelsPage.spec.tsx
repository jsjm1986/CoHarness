import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ORGANIZATION_MODEL_SETTINGS_SCHEMA } from '../../../src/organization-model-settings-schema.ts'
import * as api from '../api.ts'
import { PendingEditsProvider } from '../pending-edits.tsx'
import { ModelsPage } from './ModelsPage.tsx'
import { OrganizationModelsEditor } from '../components/OrganizationModelsEditor.tsx'

vi.mock('../api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.ts')>()
  return {
    ...actual,
    describeOrganizationCredentials: vi.fn(),
    describeOrganizationModelSettings: vi.fn(),
    discoverOrganizationModels: vi.fn(),
    getModelAccess: vi.fn(),
    getDigestModelSettings: vi.fn(),
    listModelProviders: vi.fn(),
    listModelRegistrations: vi.fn(),
    listModels: vi.fn(),
    listUsers: vi.fn(),
    mutateOrganizationModelSettings: vi.fn(),
    saveModel: vi.fn(),
    setModelAccess: vi.fn(),
    setOrganizationCredential: vi.fn(),
    unsetOrganizationCredential: vi.fn(),
  }
})

const profile = {
  displayName: '组织主连接',
  apiKeyEnv: 'DSH_ORG_PRIMARY_API_KEY',
  api: 'openai-responses',
  baseURL: 'https://api.example.com/v1',
  models: [{
    id: 'deepseek-chat',
    name: 'DeepSeek Chat',
    contextWindow: 128_000,
    maxTokens: 8_192,
  }],
  headers: { 'x-team': 'core' },
  reasoning: 'high',
}

function settingsView(revision = 3): api.OrganizationModelSettingsView {
  const providers = { 'org-primary': profile }
  return {
    writable: true,
    hasDocument: false,
    namespaces: [{
      ns: 'llm-pi-ai',
      schema: ORGANIZATION_MODEL_SETTINGS_SCHEMA,
      value: { providers },
      base: { providers: {} },
      user: { providers },
      applies: 'live',
      secrets: [{ path: ['providers', 'org-primary', 'apiKeyEnv'], set: true }],
      revision,
    }],
  }
}

const providers: api.ModelProviderRow[] = [{
  provider: 'org-primary',
  displayName: '组织主连接',
  driver: 'pi-ai',
  protocol: 'openai-responses',
  baseURL: 'https://api.example.com/v1',
  authMode: 'api-key',
  status: 'enabled',
  credentialRef: 'DSH_ORG_PRIMARY_API_KEY',
  credentialConfigured: true,
  source: 'managed',
  revision: 3,
  modelCount: 1,
  profile,
}]

const models: api.ModelGovernanceRow[] = [{
  provider: 'org-primary',
  model: 'deepseek-chat',
  displayName: 'DeepSeek Chat',
  enabled: true,
  adminAllowed: true,
  userAllowed: false,
  inputMicrosPerMillion: 1_000_000,
  outputMicrosPerMillion: 2_000_000,
  cacheReadMicrosPerMillion: 100_000,
  cacheWriteMicrosPerMillion: 200_000,
}]

const users: api.AdminUser[] = [{
  id: 7,
  username: 'alice',
  displayName: 'Alice',
  role: 'user',
  status: 'active',
  homePath: '/home/alice',
  mustChangePassword: false, autoReviewEligible: false,
  port: 9107,
  instanceState: 'running',
}]

describe('ModelsPage', () => {
  afterEach(() => cleanup())

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.describeOrganizationModelSettings).mockResolvedValue(settingsView())
    vi.mocked(api.mutateOrganizationModelSettings).mockResolvedValue(settingsView(4))
    vi.mocked(api.describeOrganizationCredentials).mockImplementation(async refs => ({
      credentials: Object.fromEntries(refs.map(ref => [ref, {
        configured: ref === 'DSH_ORG_PRIMARY_API_KEY',
        source: 'organization' as const,
        writable: true as const,
      }])),
    }))
    vi.mocked(api.setOrganizationCredential).mockResolvedValue(undefined)
    vi.mocked(api.unsetOrganizationCredential).mockResolvedValue(undefined)
    vi.mocked(api.discoverOrganizationModels).mockResolvedValue({ models: [] })
    vi.mocked(api.listModelProviders).mockResolvedValue(providers)
    vi.mocked(api.listModelRegistrations).mockResolvedValue({
      summary: { providerCount: 1, modelCount: 1, eventCount: 2, createdCount: 2, modifiedCount: 0, deletedCount: 0 },
      rows: [{
        eventId: 'registration-1', userId: 7, occurredAt: Date.parse('2026-08-24T00:00:00Z'),
        receivedAt: Date.parse('2026-08-24T00:00:00Z'), provider: 'custom', model: 'chat',
        action: 'model-created', scope: 'personal',
      }],
    })
    vi.mocked(api.listModels).mockResolvedValue(models)
    vi.mocked(api.listUsers).mockResolvedValue(users)
    vi.mocked(api.getDigestModelSettings).mockResolvedValue({ model: null, candidates: [] })
    vi.mocked(api.getModelAccess).mockResolvedValue({
      effective: { version: 1, defaultAllowed: false, models: [] },
      overrides: [],
    })
    vi.mocked(api.getDigestModelSettings).mockResolvedValue({ model: null, candidates: [] })
    vi.mocked(api.saveModel).mockResolvedValue(undefined)
    vi.mocked(api.setModelAccess).mockResolvedValue(undefined)
  })

  it('prepares the detail chunk once the catalog is ready and requests user choices on entry to a detail tab', async () => {
    const modelList = Promise.withResolvers<api.ModelGovernanceRow[]>()
    const usersList = Promise.withResolvers<api.AdminUser[]>()
    const background = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('scheduler', { postTask: background })
    vi.mocked(api.listModels).mockReturnValue(modelList.promise)
    vi.mocked(api.listUsers).mockReturnValue(usersList.promise)
    const user = userEvent.setup()
    try {
      render(<ModelsPage />)
      await screen.findByText('组织主连接')
      await waitFor(() => expect(background).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ priority: 'background' })))
      expect(api.listUsers).not.toHaveBeenCalled()
      await user.click(screen.getByRole('button', { name: '个人登记' }))
      expect(await screen.findByText('个人 Provider 与模型登记')).toBeTruthy()
      expect(screen.getByText('custom')).toBeTruthy()
      expect(api.listUsers).toHaveBeenCalledExactlyOnceWith('organization', expect.any(AbortSignal))
      await act(async () => { usersList.resolve(users) })
      expect(await screen.findByRole('option', { name: /^alice$/u })).toBeTruthy()
    } finally {
      await act(async () => { modelList.resolve(models); usersList.resolve(users) })
      vi.unstubAllGlobals()
    }
  })

  it('mounts the shared full Provider and model editor for organization settings', async () => {
    const user = userEvent.setup()
    render(<ModelsPage />)

    expect(await screen.findByText('组织主连接')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '添加提供方' })).toBeNull()
    expect(screen.getByRole('button', { name: '添加组织 Provider' })).toBeTruthy()
    expect(screen.queryByText('自定义')).toBeNull()
    expect(screen.getByText('组织')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '编辑 组织主连接 (org-primary)' }))
    await user.click(screen.getByText('自定义设置'))

    expect((screen.getByLabelText('API 地址') as HTMLInputElement).value).toBe(profile.baseURL)
    expect((screen.getByLabelText('API 协议') as HTMLSelectElement).value).toBe(profile.api)
    expect((screen.getByLabelText('模型 ID 1') as HTMLInputElement).value).toBe('deepseek-chat')
    expect((screen.getByLabelText('显示名称 1') as HTMLInputElement).value).toBe('DeepSeek Chat')
    expect(screen.getByRole('button', { name: '获取可用模型' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '恢复默认模型' })).toBeNull()
    expect(screen.queryByRole('button', { name: '登记模型' })).toBeNull()
  })

  it.each(['create', 'edit'] as const)('retains the %s Provider draft when another model view is requested', async (mode) => {
    const user = userEvent.setup()
    render(<PendingEditsProvider><ModelsPage /></PendingEditsProvider>)
    await screen.findByText('组织主连接')
    if (mode === 'create') {
      await user.click(screen.getByRole('button', { name: '添加组织 Provider' }))
      expect(screen.getByText('添加至少一个模型后才能保存组织 Provider')).toBeTruthy()
      expect(screen.queryByText('模型选择器中将不显示任何模型；目录外 ID 仍可直接发送。')).toBeNull()
      await user.type(screen.getByLabelText('Provider ID'), 'org-draft')
      await user.type(screen.getByLabelText('显示名称'), '待保存 Provider')
    } else {
      await user.click(screen.getByRole('button', { name: '编辑 组织主连接 (org-primary)' }))
      await user.click(screen.getByText('自定义设置'))
    }
    const endpoint = screen.getByLabelText('API 地址')
    await user.clear(endpoint)
    await user.type(endpoint, 'https://draft.example.invalid/v1')
    const credential = screen.getByLabelText('API 密钥')
    await user.type(credential, 'draft-key')
    await user.click(screen.getByRole('button', { name: '组织模型' }))
    expect(screen.queryByRole('dialog', { name: '保留当前编辑' })).toBeNull()
    for (const destination of ['权限与计价', '个人登记']) {
      await user.click(screen.getByRole('button', { name: destination }))
      const guard = await screen.findByRole('dialog', { name: '保留当前编辑' })
      expect(screen.getByRole('button', { name: '组织模型' }).getAttribute('aria-pressed')).toBe('true')
      expect(screen.getByLabelText('API 地址')).toBe(endpoint)
      expect(screen.getByLabelText('API 密钥')).toBe(credential)
      expect((endpoint as HTMLInputElement).value).toBe('https://draft.example.invalid/v1')
      expect((credential as HTMLInputElement).value).toBe('draft-key')
      expect((credential as HTMLInputElement).type).toBe('password')
      await user.click(within(guard).getByRole('button', { name: '留在当前页面' }))
    }
    expect(api.mutateOrganizationModelSettings).not.toHaveBeenCalled()
    expect(api.setOrganizationCredential).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '取消' }))
    await user.click(screen.getByRole('button', { name: '权限与计价' }))
    expect(screen.getByRole('button', { name: '权限与计价' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByRole('dialog', { name: '保留当前编辑' })).toBeNull()
  })

  it('routes the discovery probe through the organization model endpoint', async () => {
    const user = userEvent.setup()
    vi.mocked(api.discoverOrganizationModels).mockResolvedValue({
      models: [{ id: 'chat-probed', name: 'Probed Chat' }],
    })
    render(<ModelsPage />)
    await screen.findByText('组织主连接')
    await user.click(screen.getByRole('button', { name: '编辑 组织主连接 (org-primary)' }))
    await user.click(screen.getByText('自定义设置'))
    await user.click(screen.getByRole('button', { name: '获取可用模型' }))

    await waitFor(() => expect(api.discoverOrganizationModels).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'org-primary',
      baseURL: profile.baseURL,
      api: profile.api,
    }), expect.any(AbortSignal)))
    expect(await screen.findByText('chat-probed')).toBeTruthy()
  })

  it('shows personal registration history without exposing an organization write action', async () => {
    const user = userEvent.setup()
    render(<ModelsPage />)
    await screen.findByText('组织主连接')
    await user.click(screen.getByRole('button', { name: '个人登记' }))
    expect(await screen.findByText('个人 Provider 与模型登记')).toBeTruthy()
    expect(screen.getAllByText('新增模型').length).toBeGreaterThan(0)
    expect(screen.getByText('custom')).toBeTruthy()
    expect(api.listModelRegistrations).toHaveBeenCalled()
  })

  it('keeps a failed personal registration query separate from a successful empty result', async () => {
    vi.mocked(api.listModelRegistrations).mockRejectedValue(new Error('Registrations unavailable'))
    const user = userEvent.setup()
    render(<ModelsPage />)
    await screen.findByText('组织主连接')
    await user.click(screen.getByRole('button', { name: '个人登记' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Registrations unavailable')
    expect(screen.queryByText('暂无个人登记记录')).toBeNull()
    expect(api.listModelRegistrations).toHaveBeenCalledExactlyOnceWith({ limit: 200 }, expect.any(AbortSignal))
  })

  it('does not claim an empty organization model directory when its query fails', async () => {
    vi.mocked(api.listModels).mockRejectedValue(new Error('Directory unavailable'))
    const user = userEvent.setup()
    render(<ModelsPage />)
    expect((await screen.findByRole('alert')).textContent).toContain('Directory unavailable')
    await user.click(screen.getByRole('button', { name: '权限与计价' }))
    expect(screen.queryByText('还没有组织模型')).toBeNull()
    expect(screen.queryByText('0 个组织模型')).toBeNull()
    expect(screen.queryByText('0 个模型')).toBeNull()
    expect(api.listModels).toHaveBeenCalledOnce()
  })

  it('shows a successful empty personal registration result', async () => {
    vi.mocked(api.listModelRegistrations).mockResolvedValue({
      summary: { providerCount: 0, modelCount: 0, eventCount: 0, createdCount: 0, modifiedCount: 0, deletedCount: 0 },
      rows: [],
    })
    const user = userEvent.setup()
    render(<ModelsPage />)
    await screen.findByText('组织主连接')
    await user.click(screen.getByRole('button', { name: '个人登记' }))
    expect(await screen.findByText('暂无个人登记记录')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(api.listModelRegistrations).toHaveBeenCalledExactlyOnceWith({ limit: 200 }, expect.any(AbortSignal))
  })

  it.each(['result', 'error'] as const)('ignores a superseded registration %s after applying a new filter', async (outcome) => {
    const first = Promise.withResolvers<api.ModelRegistrationReport>()
    const second = Promise.withResolvers<api.ModelRegistrationReport>()
    const report = (provider: string): api.ModelRegistrationReport => ({
      summary: { providerCount: 1, modelCount: 1, eventCount: 1, createdCount: 1, modifiedCount: 0, deletedCount: 0 },
      rows: [{
        eventId: 'registration-' + provider, userId: 7, occurredAt: Date.parse('2026-08-24T00:00:00Z'),
        receivedAt: Date.parse('2026-08-24T00:00:00Z'), provider, model: 'chat',
        action: 'model-created', scope: 'personal',
      }],
    })
    vi.mocked(api.listModelRegistrations).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const user = userEvent.setup()
    try {
      render(<ModelsPage />)
      await screen.findByText('组织主连接')
      await user.click(screen.getByRole('button', { name: '个人登记' }))
      await screen.findByText('个人 Provider 与模型登记')
      await waitFor(() => expect(api.listModelRegistrations).toHaveBeenCalledOnce())
      const firstSignal = vi.mocked(api.listModelRegistrations).mock.calls[0]?.[1]
      const filter = screen.getByLabelText('筛选 Provider') as HTMLInputElement
      await user.type(filter, 'latest')
      await user.click(screen.getByRole('button', { name: '应用筛选' }))
      expect(firstSignal?.aborted).toBe(true)
      await waitFor(() => expect(api.listModelRegistrations).toHaveBeenLastCalledWith({ provider: 'latest', limit: 200 }, expect.any(AbortSignal)))
      await act(async () => { second.resolve(report('latest')) })
      expect((await screen.findAllByText('latest/chat')).length).toBeGreaterThan(0)
      await act(async () => {
        if (outcome === 'error') first.reject(new Error('Superseded request failed'))
        else first.resolve(report('previous'))
      })
      expect(screen.getAllByText('latest/chat').length).toBeGreaterThan(0)
      expect(screen.queryByText('previous/chat')).toBeNull()
      expect(screen.queryByText('Superseded request failed')).toBeNull()
      expect(filter.value).toBe('latest')
    } finally {
      await act(async () => { first.resolve(report('previous')); second.resolve(report('latest')) })
    }
  })

  it('applies personal registration filters only after explicit submission', async () => {
    const user = userEvent.setup()
    render(<ModelsPage />)
    await screen.findByText('组织主连接')
    await user.click(screen.getByRole('button', { name: '个人登记' }))
    await screen.findByText('个人 Provider 与模型登记')

    const initialCalls = vi.mocked(api.listModelRegistrations).mock.calls.length
    const provider = screen.getByLabelText('筛选 Provider')
    expect((screen.getByLabelText('开始日期') as HTMLInputElement).placeholder).toBe('YYYY-MM-DD')
    expect((screen.getByLabelText('结束日期') as HTMLInputElement).placeholder).toBe('YYYY-MM-DD')
    await user.type(provider, 'custom')
    expect(api.listModelRegistrations).toHaveBeenCalledTimes(initialCalls)

    await user.click(screen.getByRole('button', { name: '应用筛选' }))
    await waitFor(() => expect(api.listModelRegistrations).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'custom' }), expect.any(AbortSignal)))

    await user.click(screen.getByRole('button', { name: '重置' }))
    await waitFor(() => expect(api.listModelRegistrations).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 200 }), expect.any(AbortSignal)))
  })

  it('rejects an invalid personal registration date before requesting', async () => {
    const user = userEvent.setup()
    render(<ModelsPage />)
    await screen.findByText('组织主连接')
    await user.click(screen.getByRole('button', { name: '个人登记' }))
    await screen.findByText('个人 Provider 与模型登记')

    const initialCalls = vi.mocked(api.listModelRegistrations).mock.calls.length
    await user.type(screen.getByLabelText('开始日期'), '2026-02-31')
    await user.click(screen.getByRole('button', { name: '应用筛选' }))

    expect((await screen.findByRole('alert')).textContent).toContain('日期无效，请输入真实日期')
    expect(api.listModelRegistrations).toHaveBeenCalledTimes(initialCalls)
  })

  it('creates an org-prefixed Provider with a complete model profile and credential', async () => {
    const user = userEvent.setup()
    render(<ModelsPage />)
    await screen.findByText('组织主连接')

    await user.click(screen.getByRole('button', { name: '添加组织 Provider' }))
    const route = screen.getByLabelText('Provider ID')
    await user.type(route, 'acme')
    expect(screen.getByText('组织 Provider ID 必须匹配 org-名称，例如 org-primary。')).toBeTruthy()
    await user.clear(route)
    await user.type(route, 'org-secondary')
    await user.type(screen.getByLabelText('显示名称'), '次级连接')
    await user.type(screen.getByLabelText('API 地址'), 'https://secondary.example.com/v1')
    await user.selectOptions(screen.getByLabelText('API 协议'), 'openai-responses')
    await user.type(screen.getByLabelText('API 密钥'), 'sk-secondary')
    await user.click(screen.getByRole('button', { name: '添加模型' }))
    await user.type(screen.getByLabelText('模型 ID 1'), 'chat-v2')
    await user.type(screen.getByLabelText('显示名称 1'), 'Chat V2')
    await user.click(screen.getByRole('button', { name: '创建组织 Provider' }))

    await waitFor(() => expect(api.mutateOrganizationModelSettings).toHaveBeenCalledWith({
      expectedRevision: 3,
      ops: [{
        op: 'set',
        path: ['providers', 'org-secondary'],
        value: {
          displayName: '次级连接',
          apiKeyEnv: 'DSH_ORG_SECONDARY_API_KEY',
          api: 'openai-responses',
          baseURL: 'https://secondary.example.com/v1',
          models: [{ id: 'chat-v2', name: 'Chat V2' }],
        },
      }],
    }))
    expect(api.setOrganizationCredential).toHaveBeenCalledWith('DSH_ORG_SECONDARY_API_KEY', 'sk-secondary')
  })

  describe('account overrides', () => {
    const view = (allowed: boolean): api.ModelAccessView => ({
      effective: { version: 1, defaultAllowed: false, models: [] },
      overrides: [{ provider: 'org-primary', model: 'deepseek-chat', allowed }],
    })

    async function openDirectory() {
      vi.mocked(api.listUsers).mockResolvedValue([...users, { ...users[0]!, id: 8, username: 'bob', displayName: 'Bob' }])
      const user = userEvent.setup()
      render(<ModelsPage />)
      await screen.findByText('组织主连接')
      await user.click(screen.getByRole('button', { name: '权限与计价' }))
      const picker = await screen.findByRole('combobox', { name: '用户例外' })
      return { user, picker }
    }

    const controls = (name: string) => screen.queryAllByRole<HTMLSelectElement>('combobox', { name: `${name} 的例外` })

    it('offers retry without showing the previous account when the new read fails', async () => {
      const next = Promise.withResolvers<api.ModelAccessView>()
      vi.mocked(api.getModelAccess).mockResolvedValueOnce(view(true)).mockReturnValueOnce(next.promise).mockResolvedValue(view(false))
      const { user, picker } = await openDirectory()
      await waitFor(() => expect(controls('alice').map(row => row.value)).toEqual(['allow', 'allow']))
      await user.selectOptions(picker, '8')
      expect(controls('bob').map(row => row.value)).not.toContain('allow')
      await act(async () => { next.reject(new Error('Could not load Bob')) })
      expect((await screen.findByRole('alert')).textContent).toContain('Could not load Bob')
      expect(controls('bob')).toHaveLength(0)
      await user.click(screen.getByRole('button', { name: '刷新' }))
      expect(api.getModelAccess).toHaveBeenLastCalledWith(8)
      await waitFor(() => expect(controls('bob').map(row => row.value)).toEqual(['deny', 'deny']))
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it.each(['read', 'save readback', 'save error'] as const)('ignores a late %s after changing account', async phase => {
      const delayedRead = Promise.withResolvers<api.ModelAccessView>()
      const delayedSave = Promise.withResolvers<void>()
      const read = vi.mocked(api.getModelAccess).mockResolvedValue(view(false))
      if (phase !== 'read') read.mockResolvedValueOnce(view(false))
      if (phase === 'save error') vi.mocked(api.setModelAccess).mockReturnValueOnce(delayedSave.promise)
      else read.mockReturnValueOnce(delayedRead.promise)
      const { user, picker } = await openDirectory()
      if (phase !== 'read') {
        await waitFor(() => expect(controls('alice')[0]?.value).toBe('deny'))
        await user.selectOptions(controls('alice')[0]!, 'allow')
        expect(api.setModelAccess).toHaveBeenCalledExactlyOnceWith(7, 'org-primary', 'deepseek-chat', true)
        if (phase === 'save readback') await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
      }
      await user.selectOptions(picker, '8')
      await waitFor(() => expect(read).toHaveBeenLastCalledWith(8))
      await act(async () => {
        if (phase === 'save error') delayedSave.reject(new Error('Previous account write failed'))
        else delayedRead.resolve(view(true))
      })
      expect(controls('bob').map(row => row.value)).toEqual(['deny', 'deny'])
      expect(controls('bob').every(row => !row.disabled)).toBe(true)
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  describe('model prices', () => {
    async function openPrices(english = false) {
      const user = userEvent.setup()
      render(<ModelsPage />)
      await screen.findByText('组织主连接')
      await user.click(screen.getByRole('button', { name: english ? 'Access and pricing' : '权限与计价' }))
      const name = english ? 'Configure model governance' : '配置模型治理'
      await user.click((await screen.findAllByRole('button', { name }))[0]!)
      const dialog = within(screen.getByRole('dialog', { name }))
      const save = dialog.getByRole('button', { name: english ? 'Save governance settings' : '保存治理配置' })
      async function change(label: string, value: string) {
        const field = dialog.getByRole<HTMLInputElement>('textbox', { name: label })
        await user.clear(field)
        if (value) await user.type(field, value)
        return field
      }
      return { user, dialog, change, save }
    }

    it('sends the same integer at a half micro-unit with or without the leading zero', async () => {
      const { user, change, save } = await openPrices()
      await change('输入', '0.0001245')
      await change('输出', '.0001245')
      await change('缓存读取', ' .5 ')
      await change('缓存写入', '0.9999995')
      await user.click(save)
      expect(api.saveModel).toHaveBeenCalledExactlyOnceWith({
        ...models[0], expected: models[0], inputMicrosPerMillion: 125, outputMicrosPerMillion: 125,
        cacheReadMicrosPerMillion: 500_000, cacheWriteMicrosPerMillion: 1_000_000,
      })
    })

    it.each([
      ['输入', '   '], ['输出', '1e3'], ['缓存读取', '0x10'], ['缓存写入', '1.'], ['缓存写入', ''],
    ])('keeps the draft and blocks submission for %s set to %j', async (label, text) => {
      const { user, dialog, change, save } = await openPrices()
      const field = await change(label, text)
      await user.click(save)
      expect(api.saveModel).not.toHaveBeenCalled()
      expect(dialog.getByRole('alert').textContent).toContain(label + '单价')
      expect(field.getAttribute('aria-invalid')).toBe('true')
      expect(field.value).toBe(text)
      expect(save.hasAttribute('disabled')).toBe(false)
    })

    it('reports the field in English when rounding would exceed the safe range and permits correction', async () => {
      const key = 'coharness-admin-language'
      const previous = localStorage.getItem(key)
      localStorage.setItem(key, 'en')
      try {
        const { user, dialog, change, save } = await openPrices(true)
        await change('Output', '9007199254.7409915')
        await user.click(save)
        expect(api.saveModel).not.toHaveBeenCalled()
        expect(dialog.getByRole('alert').textContent).toContain('Output unit price exceeds')
        const corrected = await change('Output', '9007199254.740991')
        expect(corrected.hasAttribute('aria-invalid')).toBe(false)
        expect(dialog.queryByRole('alert')).toBeNull()
        await user.click(save)
        expect(api.saveModel).toHaveBeenCalledExactlyOnceWith({
          ...models[0], expected: models[0], outputMicrosPerMillion: Number.MAX_SAFE_INTEGER,
        })
      } finally {
        if (previous === null) localStorage.removeItem(key)
        else localStorage.setItem(key, previous)
      }
    })
  })

  it.each(['refreshed', 'unavailable'] as const)('retains a conflicting model draft when the catalog is %s', async refresh => {
    const original = models[0]!
    const current = { ...original, outputMicrosPerMillion: 3_500_000 }
    const list = vi.mocked(api.listModels).mockResolvedValueOnce([original])
    if (refresh === 'refreshed') list.mockResolvedValue([current])
    else list.mockRejectedValue(new Error('Catalog unavailable'))
    vi.mocked(api.saveModel).mockRejectedValueOnce(new api.AdminRequestError(409, 'settings-conflict'))
    const user = userEvent.setup()
    render(<ModelsPage />)
    await screen.findByText('组织主连接')
    await user.click(screen.getByRole('button', { name: '权限与计价' }))
    const edit = async () => {
      await user.click((await screen.findAllByRole('button', { name: '配置模型治理' }))[0]!)
      return within(screen.getByRole('dialog', { name: '配置模型治理' }))
    }
    const dialog = await edit()
    await user.click(dialog.getByLabelText('普通用户默认允许'))
    await user.click(dialog.getByRole('button', { name: '保存治理配置' }))
    expect(api.saveModel).toHaveBeenCalledExactlyOnceWith({ ...original, userAllowed: true, expected: original })
    expect((dialog.getByLabelText('普通用户默认允许') as HTMLInputElement).checked).toBe(true)
    const message = (await dialog.findByRole('alert')).textContent
    if (refresh === 'unavailable') {
      expect(message).toMatchInlineSnapshot('"模型配置已更改，本次修改未保存。暂时无法读取最新配置，请记下改动，刷新页面后重试。"')
      return
    }
    expect(message).toMatchInlineSnapshot('"模型配置已更改，本次修改未保存。请取消后重新打开编辑器，核对最新配置。"')
    await user.click(dialog.getByRole('button', { name: '取消' }))
    const reopened = await edit()
    expect((reopened.getByLabelText('输出') as HTMLInputElement).value).toBe('3.500000')
    await user.click(reopened.getByRole('button', { name: '保存治理配置' }))
    expect(api.saveModel).toHaveBeenLastCalledWith({ ...current, expected: current })
  })

  it.each([1, 1_234_567, Number.MAX_SAFE_INTEGER])('preserves all micro-unit prices when saving without edits: %s', async (inputMicrosPerMillion) => {
    const model = { ...models[0]!, inputMicrosPerMillion, cacheReadMicrosPerMillion: 1 }
    vi.mocked(api.listModels).mockResolvedValue([model])
    const user = userEvent.setup()
    render(<ModelsPage />)
    await screen.findByText('组织主连接')
    await user.click(screen.getByRole('button', { name: '权限与计价' }))
    await user.click(screen.getAllByRole('button', { name: '配置模型治理' })[0]!)
    const dialog = within(screen.getByRole('dialog', { name: '配置模型治理' }))
    await user.click(dialog.getByRole('button', { name: '保存治理配置' }))
    await waitFor(() => expect(api.saveModel).toHaveBeenCalledWith({ ...model, expected: model }))
  })

  it('keeps authorization and pricing in the governance view', async () => {
    const user = userEvent.setup()
    render(<ModelsPage />)
    await screen.findByText('组织主连接')
    await user.click(screen.getByRole('button', { name: '权限与计价' }))

    expect(await screen.findByRole('heading', { name: '组织模型权限与计价' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '登记模型' })).toBeNull()
    const override = screen.getAllByRole('combobox', { name: 'alice 的例外' })[0] as HTMLSelectElement
    await waitFor(() => expect(override.disabled).toBe(false))
    await user.selectOptions(override, 'allow')
    await waitFor(() => expect(api.setModelAccess).toHaveBeenCalledWith(7, 'org-primary', 'deepseek-chat', true))

    await user.click(screen.getAllByRole('button', { name: '配置模型治理' })[0]!)
    const dialog = within(screen.getByRole('dialog', { name: '配置模型治理' }))
    expect(dialog.getByText('org-primary/deepseek-chat')).toBeTruthy()
    expect(dialog.queryByLabelText('Provider ID')).toBeNull()
    const inputPrice = dialog.getByLabelText('输入')
    await user.clear(inputPrice)
    await user.type(inputPrice, '1.5000')
    await user.click(dialog.getByRole('button', { name: '保存治理配置' }))
    await waitFor(() => expect(api.saveModel).toHaveBeenCalledWith({
      ...models[0],
      expected: models[0],
      inputMicrosPerMillion: 1_500_000,
    }))
  })
})
