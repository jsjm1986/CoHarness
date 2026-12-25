// @vitest-environment jsdom
/** The image purpose of a model row, in the editor shared by personal, project, and organization settings. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { LLM_IMAGE_APIS } from '@deepseek-ai/dsh-llm'
import { ModelListEditor, type ModelDraft, type ProbeTarget } from '../src/client/ModelListEditor.tsx'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

/** Render the editor over live rows and report every change. */
function mount(rows: ModelDraft[], probe: Partial<ProbeTarget> = {}, discovered: object[] = []) {
  const changed = vi.fn<(rows: ModelDraft[]) => void>()
  function Host() {
    const [models, setModels] = useState(rows)
    return <ModelListEditor models={models} reasoningLevels={['low', 'high']} onChange={(next) => { changed(next); setModels(next) }}
      probe={{ settingsNs: 'llm-pi-ai', baseURL: 'https://relay.test/v1', api: 'openai-completions', ...probe }}
      discoverModels={vi.fn(async () => ({ ok: true, value: discovered })) as never} t={key => en[key]} disabled={false} />
  }
  render(<Host />)
  return changed
}
const expand = () => { fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` })) }

it('drops conversation limits when a model becomes an image model, and stores a chosen format', () => {
  const changed = mount([{ id: 'painter', contextWindow: 1000, maxTokens: 100, reasoningEfforts: { low: 'low' } }])
  expand()
  expect(screen.queryByLabelText(`${en.modelImageApi} 1`)).toBeNull()
  fireEvent.change(screen.getByLabelText(`${en.modelPurpose} 1`), { target: { value: 'image-generation' } })
  expect(changed).toHaveBeenLastCalledWith([{ id: 'painter', kind: 'image-generation' }])
  expect(screen.queryByLabelText(`${en.modelContextWindow} 1`)).toBeNull()

  const format = screen.getByLabelText<HTMLSelectElement>(`${en.modelImageApi} 1`)
  expect([...format.options].map(option => option.value)).toEqual(['', ...LLM_IMAGE_APIS])
  expect(format.value).toBe('')
  fireEvent.change(format, { target: { value: 'google' } })
  fireEvent.click(screen.getByLabelText(`${en.modelEditsImages} 1`))
  expect(changed).toHaveBeenLastCalledWith([{ id: 'painter', kind: 'image-generation', imageApi: 'google', input: ['text', 'image'] }])

  fireEvent.change(screen.getByLabelText(`${en.modelPurpose} 1`), { target: { value: 'chat' } })
  expect(changed).toHaveBeenLastCalledWith([{ id: 'painter', input: ['text', 'image'] }])
})

it('offers the image purpose only where the route can serve it', () => {
  mount([{ id: 'claude' }], { api: 'anthropic-messages' })
  expand()
  expect(screen.queryByLabelText(`${en.modelPurpose} 1`)).toBeNull()
  cleanup()
  mount([{ id: 'gemini-3-pro-image' }], { api: 'google-generative-ai' })
  expand()
  expect(screen.getByLabelText(`${en.modelPurpose} 1`)).toBeTruthy()
})
