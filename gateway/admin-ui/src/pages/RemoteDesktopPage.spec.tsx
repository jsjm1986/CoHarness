/** Endpoint edits require a successful configuration read, independent of the other sections. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api.ts'
import { RemoteDesktopPage } from './RemoteDesktopPage.tsx'

vi.mock('../api.ts', () => ({
  listRemoteDesktopEndpoints: vi.fn<typeof api.listRemoteDesktopEndpoints>(),
  listRemoteDesktopGrants: vi.fn<typeof api.listRemoteDesktopGrants>(),
  listRemoteDesktopAudit: vi.fn<typeof api.listRemoteDesktopAudit>(),
  listUsers: vi.fn<typeof api.listUsers>(),
  getDesktopEnvironment: vi.fn<typeof api.getDesktopEnvironment>(),
  saveRemoteDesktopEndpoints: vi.fn<typeof api.saveRemoteDesktopEndpoints>(),
  createRemoteDesktopGrant: vi.fn<typeof api.createRemoteDesktopGrant>(),
  revokeRemoteDesktopGrant: vi.fn<typeof api.revokeRemoteDesktopGrant>(),
  setRemoteDesktopGrantLevel: vi.fn<typeof api.setRemoteDesktopGrantLevel>(),
}))

const original = { nodeId: 'studio', desktop: 'shared', host: 'studio.example', port: 5910 }

describe('RemoteDesktopPage', () => {
  afterEach(cleanup)
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(api.listRemoteDesktopEndpoints).mockResolvedValue({ endpoints: [original] })
    vi.mocked(api.listRemoteDesktopGrants).mockResolvedValue({ grants: [] })
    vi.mocked(api.listRemoteDesktopAudit).mockResolvedValue({ events: [] })
    vi.mocked(api.listUsers).mockResolvedValue([])
    vi.mocked(api.getDesktopEnvironment).mockResolvedValue({ state: 'detected', reason: 'display-environment' })
    vi.mocked(api.saveRemoteDesktopEndpoints).mockImplementation(async endpoints => ({ endpoints }))
  })

  it.each(['audit', 'grants'])('preserves the loaded endpoints when the %s request fails', async (section) => {
    if (section === 'audit') vi.mocked(api.listRemoteDesktopAudit).mockRejectedValueOnce(new Error('unavailable'))
    else vi.mocked(api.listRemoteDesktopGrants).mockRejectedValueOnce(new Error('unavailable'))
    render(<RemoteDesktopPage />)
    await screen.findByRole('alert')
    fireEvent.click(await screen.findByRole('button', { name: '添加端点' }))
    const editor = within(screen.getByRole('dialog', { name: '添加远程端点' }))
    fireEvent.change(editor.getByLabelText(/^节点标识/), { target: { value: 'office' } })
    fireEvent.change(editor.getByLabelText(/^主机/), { target: { value: 'office.example' } })
    fireEvent.click(editor.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.saveRemoteDesktopEndpoints).toHaveBeenCalledExactlyOnceWith([
      original, { nodeId: 'office', host: 'office.example', port: 5900 },
    ]))
    await screen.findByText('端点配置已保存。')
    expect(screen.getByText('studio.example')).toBeTruthy()
    expect(screen.getByText('office.example')).toBeTruthy()
    expect(screen.queryByText(section === 'audit' ? '暂无审计事件' : '尚未签发远程桌面授权')).toBeNull()
  })

  it('allows editing an empty configuration only after a successful retry', async () => {
    vi.mocked(api.listRemoteDesktopEndpoints).mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ endpoints: [] })
    render(<RemoteDesktopPage />)
    await screen.findByRole('alert')
    expect(screen.queryByRole('button', { name: '添加端点' })).toBeNull()
    expect(screen.queryByText('尚未配置远程桌面端点')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await screen.findByText('尚未配置远程桌面端点')
    expect(screen.getByRole('button', { name: '添加端点' })).toBeTruthy()
    expect(api.saveRemoteDesktopEndpoints).not.toHaveBeenCalled()
  })

  it('keeps the newer configuration while a previous audit or endpoint read is pending', async () => {
    const first = Promise.withResolvers<{ endpoints: api.RemoteDesktopEndpoint[] }>()
    const audit = Promise.withResolvers<{ events: api.RemoteDesktopAuditEvent[] }>()
    vi.mocked(api.listRemoteDesktopEndpoints).mockReturnValueOnce(first.promise)
    vi.mocked(api.listRemoteDesktopAudit).mockReturnValueOnce(audit.promise)
    render(<RemoteDesktopPage />)
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await screen.findByText('studio.example')
    await act(async () => {
      first.resolve({ endpoints: [] })
      audit.resolve({ events: [] })
      await Promise.all([first.promise, audit.promise])
    })
    expect(screen.getByText('studio.example')).toBeTruthy()
    expect(screen.queryByText('尚未配置远程桌面端点')).toBeNull()
  })
})
