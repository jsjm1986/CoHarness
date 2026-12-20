// @vitest-environment jsdom
/** The operator takes control explicitly. Closing the dialog never returns control. */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentTerminalId } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { AgentTerminalControls } from '@deepseek-ai/dsh-api-terminal-controller/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { AgentTerminals } from '../src/client/AgentTerminals.tsx'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const first = { id: 'one' as AgentTerminalId, title: 'build', control: 'user' as const, running: true }
const second = { id: 'two' as AgentTerminalId, title: 'test', control: 'agent' as const, running: false }

function harness() {
  const controls = {
    onRevoke: () => () => {},
    list: vi.fn<AgentTerminalControls['list']>(async () => [first, second]),
    read: vi.fn<AgentTerminalControls['read']>(async id => 'output ' + id),
    write: vi.fn<AgentTerminalControls['write']>(async () => {}),
    handBack: vi.fn<AgentTerminalControls['handBack']>(async () => true),
  }
  const open = () => render(<AgentTerminals controls={controls} close={vi.fn()} t={makeTranslate(en)} />)
  return { controls, open }
}

async function waitForFirstTerminal(ui: ReturnType<typeof render>) {
  await ui.findByText('output one')
  await waitFor(() => { expect(ui.getByLabelText(en.agentInput)).toHaveProperty('disabled', false) })
}

it('clears the draft on terminal changes, hides stale output after a denied refresh and can recover to an empty list', async () => {
  const { open, controls } = harness()
  const ui = open()
  await waitForFirstTerminal(ui)
  fireEvent.change(ui.getByLabelText(en.agentInput), { target: { value: 'draft' } })
  const chooser = ui.getByRole('combobox')
  fireEvent.change(chooser, { target: { value: second.id } })
  await ui.findByText('output two')
  expect(ui.queryByLabelText(en.agentInput)).toBeNull()
  fireEvent.change(chooser, { target: { value: '' } })
  await waitForFirstTerminal(ui)
  expect(ui.getByLabelText(en.agentInput)).toHaveProperty('value', '')
  controls.read.mockRejectedValueOnce(new Error('no access'))
  const refresh = ui.getByRole('button', { name: en.agentRefresh })
  fireEvent.click(refresh)
  expect((await ui.findByRole('alert')).textContent).toBe(en.agentDenied)
  expect(ui.queryByText('output one')).toBeNull()
  expect(ui.queryByRole('combobox')).toBeNull()
  controls.list.mockResolvedValue([])
  fireEvent.click(refresh)
  await ui.findByText(en.agentNone)
  expect(ui.queryByRole('alert')).toBeNull()
  expect(controls.write).not.toHaveBeenCalled()
})

it('requires a refresh after uncertain delivery and never repeats the submitted text', async () => {
  const { open, controls } = harness()
  const ui = open()
  const pending = Promise.withResolvers<undefined>()
  controls.write.mockReturnValueOnce(pending.promise)
  await waitForFirstTerminal(ui)
  const input = ui.getByLabelText(en.agentInput)
  fireEvent.change(input, { target: { value: 'status' } })
  const send = ui.getByRole('button', { name: en.agentSend })
  act(() => { send.click(); send.click() })
  expect(controls.write).toHaveBeenCalledExactlyOnceWith(first.id, 'status\r', expect.any(AbortSignal))
  await act(async () => { pending.reject(new Error('transport closed')) })
  expect(ui.getByRole('alert').textContent).toBe(en.agentDenied)
  expect(input).toHaveProperty('disabled', true)
  fireEvent.click(ui.getByRole('button', { name: en.agentRefresh }))
  await waitFor(() => { expect(input).toHaveProperty('disabled', false) })
  expect(input).toHaveProperty('value', '')
  expect(controls.write).toHaveBeenCalledOnce()
})

it.each(['resolved', 'rejected'])('aborts pending input without refreshing a closed terminal after a late %s write', async (outcome) => {
  const { open, controls } = harness()
  const pending = Promise.withResolvers<undefined>()
  controls.write.mockReturnValueOnce(pending.promise)
  const ui = open()
  await waitForFirstTerminal(ui)
  fireEvent.change(ui.getByLabelText(en.agentInput), { target: { value: 'test' } })
  fireEvent.click(ui.getByRole('button', { name: en.agentSend }))
  const signal = controls.write.mock.calls[0]![2]
  controls.list.mockClear()
  ui.unmount()
  expect(signal.aborted).toBe(true)
  await act(async () => {
    if (outcome === 'resolved') pending.resolve(undefined)
    else pending.reject(new Error('after close'))
  })
  expect(controls.list).not.toHaveBeenCalled()
  expect(controls.handBack).not.toHaveBeenCalled()
})

it.each(['resolved', 'rejected'])('discards a late %s read after dismissal', async (outcome) => {
  const { open, controls } = harness()
  const pending = Promise.withResolvers<string>()
  controls.read.mockReturnValueOnce(pending.promise)
  const ui = open()
  await waitFor(() => { expect(controls.read).toHaveBeenCalledOnce() })
  const signal = controls.read.mock.calls[0]![1]
  ui.unmount()
  expect(signal.aborted).toBe(true)
  await act(async () => {
    if (outcome === 'resolved') pending.resolve('old output')
    else pending.reject(new Error('after close'))
  })
  expect(controls.list).toHaveBeenCalledOnce()
})

it('sends one line only on request, then hands back to the Agent only after an explicit click', async () => {
  const id = 'pty-1' as AgentTerminalId
  let control: 'agent' | 'user' = 'agent'
  const controls: AgentTerminalControls = {
    onRevoke: () => () => {},
    list: async () => [{ id, title: 'build', control, running: true }],
    read: async () => 'ready',
    write: vi.fn(async () => { control = 'user' }),
    handBack: vi.fn(async () => { control = 'agent'; return true }),
  }
  const close = vi.fn()
  const view = render(<AgentTerminals controls={controls} close={close} t={makeTranslate(en)} />)
  await view.findByText('ready')
  const input = view.getByLabelText(en.agentInput)
  fireEvent.change(input, { target: { value: '用户输入' } })
  expect(controls.write).not.toHaveBeenCalled()
  fireEvent.click(view.getByRole('button', { name: en.agentTake }))
  await waitFor(() => { expect(controls.write).toHaveBeenCalledExactlyOnceWith(id, '用户输入\r', expect.any(AbortSignal)) })
  expect(controls.handBack).not.toHaveBeenCalled()
  fireEvent.click(await view.findByRole('button', { name: en.handBack }))
  await waitFor(() => { expect(controls.handBack).toHaveBeenCalledOnce() })
  view.unmount()
  expect(controls.handBack).toHaveBeenCalledOnce()
})
