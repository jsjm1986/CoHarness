// @vitest-environment jsdom
/** The operator takes control explicitly. Closing the dialog never returns control. */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentTerminalId } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { AgentTerminalControls } from '@deepseek-ai/dsh-api-terminal-controller/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { AgentTerminals } from '../src/client/AgentTerminals.tsx'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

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
