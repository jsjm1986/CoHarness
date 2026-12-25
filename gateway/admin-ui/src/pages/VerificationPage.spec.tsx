import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as api from '../api.ts'
import { VerificationPage } from './VerificationPage.tsx'
import { zh } from './verification.copy.ts'

vi.mock('../api.ts', () => ({
  changeVerificationHost: vi.fn<typeof api.changeVerificationHost>(),
  listVerificationHosts: vi.fn<typeof api.listVerificationHosts>(),
}))
const host: api.VerificationHost = {
  targetId: 7, revision: '4', verificationId: '4c51c6e8-657b-4ffd-bdfa-18482586b12a', enabled: false, host: 'ci-b',
  configuration: { name: 'CI', node: '/bin/node', helper: '/opt/helper.mjs', helperHash: 'a'.repeat(64), workspace: '/srv/work',
    verificationTasks: [{ name: 'unit', argv: ['npm', 'test'] }] },
  grants: [{ projectId: 17, userId: 23 }],
}
afterEach(cleanup)
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api.listVerificationHosts).mockResolvedValue({ available: true, hosts: [host] })
  vi.mocked(api.changeVerificationHost).mockResolvedValue({ targetId: 7, revision: '5' })
})
it('requires a separate confirmation to enable a displayed machine revision', async () => {
  render(<VerificationPage />)
  await screen.findByText(host.verificationId)
  await userEvent.click(screen.getByRole('button', { name: zh.enable }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText(zh.setup)).toBeTruthy()
  expect(api.changeVerificationHost).not.toHaveBeenCalled()
  await userEvent.click(dialog.getByRole('button', { name: zh.confirm }))
  expect(api.changeVerificationHost).toHaveBeenCalledWith({ action: 'enable', targetId: 7, revision: '4' })
})
it('keeps the machine alias fixed and saves only named argument lists with the selected project and account', async () => {
  render(<VerificationPage />)
  await userEvent.click(await screen.findByRole('button', { name: zh.edit }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByDisplayValue('ci-b').hasAttribute('disabled')).toBe(true)
  const input = dialog.getByDisplayValue('["npm","test"]')
  const save = dialog.getByRole('button', { name: zh.save })
  fireEvent.change(input, { target: { value: 'npm test' } })
  await userEvent.click(save)
  expect(dialog.getByText(zh.invalid)).toBeTruthy()
  expect(api.changeVerificationHost).not.toHaveBeenCalled()
  fireEvent.change(input, { target: { value: '["node","--test"]' } })
  await userEvent.click(save)
  await waitFor(() => expect(api.changeVerificationHost).toHaveBeenCalledWith({
    action: 'update', targetId: 7, revision: '4', grants: host.grants,
    configuration: { ...host.configuration, verificationTasks: [{ name: 'unit', argv: ['node', '--test'] }] },
  }))
})
it('can register machines before installing the plugin but keeps activation disabled', async () => {
  vi.mocked(api.listVerificationHosts).mockResolvedValueOnce({ available: false, hosts: [host] })
  render(<VerificationPage />)
  await screen.findByText(zh.inactive)
  expect(screen.getByRole('button', { name: zh.enable }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('button', { name: zh.create }).hasAttribute('disabled')).toBe(false)
})
