// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { DeepSeekModelsEditor, modelDrafts } from '../src/client/DeepSeekModelsEditor.tsx'
import { en } from '../src/client/locales.ts'
import { protocolReasoningLevels } from '../src/client/protocol-rules.ts'

afterEach(cleanup)

it('restricts Gemini to supported thinking levels in schema order', () => {
  const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  expect(protocolReasoningLevels('google-generative-ai', levels)).toEqual({
    levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], levelsOnly: true,
  })
  expect(protocolReasoningLevels(undefined, levels)).toEqual({ levels, levelsOnly: false })
})

it('inserts collapsed models above or below a row and keeps unfinished capacity text with its model', () => {
  const change = vi.fn()
  function Editor({ disabled }: { disabled: boolean }) {
    const [models, setModels] = useState(() => modelDrafts([{ id: 'one' }, { id: 'two' }, { id: 'three' }]))
    return <DeepSeekModelsEditor models={models} overridden defaultContextWindow={undefined} defaultMaxTokens={undefined}
      t={key => en[key]} disabled={disabled} onChange={(next) => { setModels(next); change(next) }} />
  }
  const ui = render(<Editor disabled={false} />)
  const handle = (index: number) => screen.getByLabelText(en.moveModelUp + ' ' + String(index)).closest('[draggable]')!
  const input = (index: number) => screen.getByLabelText<HTMLInputElement>(en.modelId + ' ' + String(index))
  const dataTransfer = { effectAllowed: 'none' }
  const start = (index: number) => fireEvent.dragStart(handle(index), { dataTransfer })
  const drop = (index: number, y: number) => {
    const event = createEvent.drop(input(index), { dataTransfer })
    Object.defineProperty(event, 'clientY', { value: y })
    fireEvent(input(index), event)
  }
  fireEvent.click(screen.getByLabelText(en.modelAdvanced + ' 2'))
  fireEvent.change(screen.getByLabelText(en.modelContextWindow + ' 2'), { target: { value: 'editing' } })
  expect(start(2)).toBe(false)
  change.mockClear()
  expect(start(1)).toBe(true)
  expect(dataTransfer.effectAllowed).toBe('move')
  expect(fireEvent.dragOver(input(3), { dataTransfer })).toBe(false)
  drop(3, 10)
  expect([input(1).value, input(2).value, input(3).value]).toEqual(['two', 'three', 'one'])
  expect(screen.getByLabelText<HTMLInputElement>(en.modelContextWindow + ' 1').value).toBe('editing')
  start(3)
  drop(1, -10)
  expect([input(1).value, input(2).value, input(3).value]).toEqual(['one', 'two', 'three'])
  start(1)
  drop(1, 10)
  start(3)
  ui.rerender(<Editor disabled />)
  drop(1, -10)
  expect(start(1)).toBe(false)
  expect(change).toHaveBeenCalledTimes(2)
})
