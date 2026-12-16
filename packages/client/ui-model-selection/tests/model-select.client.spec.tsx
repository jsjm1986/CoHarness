// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { InProcessApiClient } from '@deepseek-ai/dsh-host-apiproxy/client'
import type { ComponentProps } from 'react'
import { ModelDirectory, type ModelDirectoryState } from '../src/client/directory.ts'
import { ModelSelect as ModelSelectSeat } from '../src/client/ModelSelect.tsx'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { useMemo } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { zh } from '../src/client/locales.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'

function ModelSelect({ directory, ...props }: Omit<ComponentProps<typeof ModelSelectSeat>, 'useModelDirectory' | 'selectionError'>
  & { directory: SnapshotStore<ModelDirectoryState> }) {
  const useModelDirectory = useMemo(() => bindSnapshotSelector(directory), [directory])
  return <ModelSelectSeat {...props} useModelDirectory={useModelDirectory} selectionError={() => directory.getSnapshot().error} />
}

// The seat's key domain is model ∪ common; the stub mirrors the real lookup
// chain: package dictionary, then common vocabulary, then the key.
const t: ComponentProps<typeof ModelSelect>['t'] = (key, params) => {
  const template = (zh as Record<string, string>)[key]
    ?? (commonZh as Record<string, string>)[key]
    ?? key
  return params === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

const reasoning = {
  efforts: [
    { id: 'off', name: 'Off' },
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Max', description: 'Largest budget' },
  ],
  defaultEffort: 'high',
}

function state(overrides: Partial<ModelDirectoryState> = {}): ModelDirectoryState {
  return {
    current: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    routable: true,
    groups: [{
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning }],
    }],
    failures: [],
    status: 'ready',
    pending: null,
    error: null,
    ...overrides,
  }
}

const scrollIntoView = vi.fn()
beforeEach(() => {
  scrollIntoView.mockClear()
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrollIntoView })
  onTestFinished(() => {
    if (descriptor === undefined) Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    else Object.defineProperty(Element.prototype, 'scrollIntoView', descriptor)
  })
})

afterEach(cleanup)

describe('ModelSelect popup ownership', () => {
  const catalog = [{
    id: 'deepseek-official', name: 'DeepSeek',
    models: [
      { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning },
      ...Array.from({ length: 4 }, (_, index) => ({ id: `model-${index}`, name: `Model ${index}` })),
    ],
  }]

  it('lets section search select with arrows and Enter while Tab reaches the highlighted result', async () => {
    const select = vi.fn().mockResolvedValue(true)
    const props = { locked: false, available: true, directory: createSnapshotStore(state({ groups: catalog })),
      load: vi.fn(), select, t, presentation: 'section' as const }
    const { rerender } = render(<ModelSelect {...props} />)
    const search = screen.getByRole('searchbox')
    search.focus()
    fireEvent.change(search, { target: { value: 'model' } })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    const result = screen.getByRole('menuitemradio', { name: 'Model 1' })
    expect(search.getAttribute('aria-activedescendant')).toBe(result.id)
    expect(fireEvent.keyDown(search, { key: 'Tab' })).toBe(true)
    expect(result.tabIndex).toBe(0)
    expect(select).not.toHaveBeenCalled()
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    expect(select).not.toHaveBeenCalled()
    await act(async () => { fireEvent.keyDown(search, { key: 'Enter' }) })
    expect(select).toHaveBeenCalledWith({ provider: 'deepseek-official', model: 'model-1' })
    rerender(<ModelSelect {...props} locked />)
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(select).toHaveBeenCalledOnce()
  })

  it.each(['model', 'reasoning'] as const)('announces a rejected %s change in Session Settings', async (settingsSection) => {
    const directory = createSnapshotStore(state({ groups: catalog }))
    const select = vi.fn(async () => {
      directory.set(state({ groups: catalog, status: 'error', error: '请选择其他模型' }))
      return false
    })
    render(<ModelSelect locked={false} available directory={directory} load={vi.fn()} select={select} t={t}
      presentation="section" settingsSection={settingsSection} />)
    fireEvent.click(screen.getByRole('menuitemradio', { name: settingsSection === 'model' ? 'Model 1' : 'Max' }))
    expect((await screen.findByRole('alert')).textContent).toContain('请选择其他模型')
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
    expect(screen.getByRole('menuitemradio', { checked: true }).textContent)
      .toContain(settingsSection === 'model' ? 'DeepSeek-V4-Flash' : 'High')
  })

  it('keeps the reopened menu when a previous selection finishes', async () => {
    const saved = Promise.withResolvers<boolean>()
    render(<ModelSelect locked={false} available directory={createSnapshotStore(state())} load={vi.fn()}
      select={() => saved.promise} t={t} />)
    const trigger = screen.getByRole('button', { name: /选择模型/ })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Max' }))
    fireEvent.keyDown(trigger, { key: 'Escape' })
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(trigger)
    const menu = screen.getByRole('menu')
    await act(async () => { saved.resolve(true) })
    expect(screen.queryByRole('menu')).toBe(menu)
  })

  it('keeps section Tab traversal native and locks its options with the owning composer', () => {
    const select = vi.fn().mockResolvedValue(true)
    const props = { locked: false, available: true, directory: createSnapshotStore(state()),
      load: vi.fn(), select, t, presentation: 'section' as const, settingsSection: 'reasoning' as const }
    const { rerender } = render(<ModelSelect {...props} />)
    const high = screen.getByRole('menuitemradio', { name: 'High' })
    expect(fireEvent.keyDown(high, { key: 'Tab' })).toBe(true)
    expect(screen.queryByRole('menu')).toBeNull()
    rerender(<ModelSelect {...props} locked />)
    for (const option of screen.getAllByRole('menuitemradio')) {
      expect((option as HTMLButtonElement).disabled).toBe(true)
      fireEvent.click(option)
    }
    expect(select).not.toHaveBeenCalled()
  })

  it('portals the desktop menu within viewport bounds while preserving inside focus', () => {
    const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')!
    const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 200 })
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 300 })
    try {
      const { container } = render(<ModelSelect locked={false} available
        directory={createSnapshotStore(state())} load={vi.fn()} select={vi.fn().mockResolvedValue(true)} t={t} />)
      const trigger = screen.getByRole('button', { name: /选择模型/ })
      fireEvent.click(trigger)
      const menu = screen.getByRole('menu')
      expect(container.contains(menu)).toBe(false)
      expect(menu.parentElement).toBe(document.body)
      expect(menu.style.left).toBe('12px')
      expect(menu.style.top).toBe('12px')
      fireEvent.mouseDown(menu)
      fireEvent.blur(trigger, { relatedTarget: menu })
      expect(screen.getByRole('menu')).toBe(menu)
      fireEvent.mouseDown(document.body)
      expect(screen.queryByRole('menu')).toBeNull()
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', width)
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', height)
    }
  })

  it.each(['locked', 'unavailable'] as const)('closes a %s menu without restoring stale disclosure on recovery', (reason) => {
    const props = { locked: false, available: true, directory: createSnapshotStore(state()),
      load: vi.fn(), select: vi.fn().mockResolvedValue(true), t }
    const { rerender } = render(<ModelSelect {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /选择模型/ }))
    expect(screen.getByRole('menu')).toBeTruthy()
    rerender(<ModelSelect {...props} locked={reason === 'locked'} available={reason !== 'unavailable'} />)
    expect(screen.queryByRole('menu')).toBeNull()
    rerender(<ModelSelect {...props} />)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('ModelSelect reasoning effort', () => {
  it('names the current selection on the trigger and a section-level effort picker', async () => {
    const directory = createSnapshotStore<ModelDirectoryState>(state())
    const select = vi.fn(async (selection: ModelSelection) => {
      directory.set(state({ current: selection }))
      return true
    })
    const { rerender } = render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
    />)
    expect(screen.getByRole('button', { name: '选择模型，当前 DeepSeek-V4-Flash，推理等级 High' })).toBeTruthy()
    rerender(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
      presentation="section"
      settingsSection="reasoning"
    />)
    expect(screen.queryByRole('menuitemradio', { name: 'Off' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Max/ }))
    await waitFor(() => {
      expect(select).toHaveBeenCalledWith({
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
        reasoningEffort: 'max',
      })
    })
  })

  it('renders effort names without descriptions and submits the effort as part of the session selection', async () => {
    const directory = createSnapshotStore<ModelDirectoryState>(state())
    const select = vi.fn(async (selection: ModelSelection) => {
      directory.set(state({ current: selection }))
      return true
    })
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
    />)

    const trigger = screen.getByRole('button', {
      name: '选择模型，当前 DeepSeek-V4-Flash，推理等级 High',
    })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    expect(screen.getAllByRole('menuitemradio').map(item => item.textContent))
      .toEqual(['High', 'Max'])
    expect(screen.queryByText('Largest budget')).toBeNull()

    fireEvent.click(screen.getByRole('menuitemradio', { name: /Max/ }))
    await waitFor(() => {
      expect(select).toHaveBeenCalledWith({
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
        reasoningEffort: 'max',
      })
      expect(trigger.getAttribute('aria-label')).toBe('选择模型，当前 DeepSeek-V4-Flash，推理等级 Max')
    })
  })

  it('spins on the trigger and the chosen model row until the selection settles, across pane changes', async () => {
    const groups = [{
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
      ],
    }]
    const directory = createSnapshotStore<ModelDirectoryState>(state({ groups }))
    let settle!: () => void
    const select = vi.fn((selection: ModelSelection) => {
      directory.set(state({ groups, status: 'selecting', pending: selection }))
      return new Promise<boolean>((resolve) => {
        settle = () => {
          directory.set(state({ groups, current: selection }))
          resolve(true)
        }
      })
    })
    render(<ModelSelect locked={false} available directory={directory} load={vi.fn()} select={select} t={t} />)
    const spinners = () => document.querySelectorAll('[data-state="ongoing"]')

    const trigger = screen.getByRole('button', { name: /选择模型|当前/ })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /DeepSeek-V4-Pro/ }))
    expect(spinners()).toHaveLength(2)
    expect(screen.getByRole('menuitemradio', { name: /DeepSeek-V4-Pro/ }).querySelector('[data-state="ongoing"]')).not.toBeNull()
    expect(trigger.querySelector('[data-state="ongoing"]')).not.toBeNull()
    expect(trigger.getAttribute('aria-busy')).toBe('true')

    // Leaving the pane unmounts the row; the trigger keeps the feedback.
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.queryByRole('menuitemradio')).toBeNull()
    expect(spinners()).toHaveLength(1)
    expect(trigger.querySelector('[data-state="ongoing"]')).not.toBeNull()

    await act(async () => { settle() })
    expect(spinners()).toHaveLength(0)
    expect(trigger.getAttribute('aria-busy')).toBe('false')
  })

  it('spins on the chosen effort row only', () => {
    const directory = createSnapshotStore<ModelDirectoryState>(state())
    const select = vi.fn((selection: ModelSelection) => {
      directory.set(state({ status: 'selecting', pending: selection }))
      return new Promise<boolean>(() => {})
    })
    render(<ModelSelect locked={false} available directory={directory} load={vi.fn()} select={select} t={t} />)

    fireEvent.click(screen.getByRole('button', { name: /选择模型|当前/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Max/ }))
    expect(screen.getAllByRole('menuitemradio')
      .filter(row => row.querySelector('[data-state="ongoing"]') !== null)
      .map(row => row.textContent)).toEqual(['Max'])
  })

  it('offers provider default only when the adapter does not configure a model default', () => {
    const directory = createSnapshotStore(state({
      groups: [{
        id: 'provider',
        name: 'Provider',
        models: [{
          id: 'model',
          name: 'Model',
          reasoning: { efforts: [{ id: 'standard', name: 'Standard' }] },
        }],
      }],
      current: { provider: 'provider', model: 'model' },
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue(true)}
      t={t}
    />)

    fireEvent.click(screen.getByRole('button', {
      name: '选择模型，当前 Model，推理等级 Default',
    }))
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    expect(screen.getAllByRole('menuitemradio').map(item => item.textContent))
      .toEqual(['Default', 'Standard'])
  })

  const withOff = (provider: string, defaultEffort: string): ModelDirectoryState['groups'] => [{
    id: provider,
    name: 'Provider',
    models: [{
      id: 'model',
      name: 'Model',
      reasoning: {
        efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
        defaultEffort,
      },
    }],
  }]

  it.each([
    { provider: 'deepseek-official', defaultEffort: 'high', rows: ['Low', 'High'] },
    { provider: 'deepseek-account', defaultEffort: 'high', rows: ['Low', 'High'] },
    { provider: 'deepseek-official', defaultEffort: 'off', rows: ['Off', 'Low', 'High'] },
    { provider: 'gateway', defaultEffort: 'high', rows: ['Off', 'Low', 'High'] },
  ])('lists $rows for $provider with the model default $defaultEffort', ({ provider, defaultEffort, rows }) => {
    const directory = createSnapshotStore(state({
      groups: withOff(provider, defaultEffort),
      current: { provider, model: 'model' },
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue(true)}
      t={t}
    />)

    fireEvent.click(screen.getByRole('button', { name: /^选择模型/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    expect(screen.getAllByRole('menuitemradio').map(item => item.textContent)).toEqual(rows)
  })

  it('names a saved off selection on a DeepSeek route without listing it', () => {
    const directory = createSnapshotStore(state({
      groups: withOff('deepseek-official', 'high'),
      current: { provider: 'deepseek-official', model: 'model', reasoningEffort: 'off' },
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue(true)}
      t={t}
    />)

    fireEvent.click(screen.getByRole('button', { name: '选择模型，当前 Model，推理等级 Off' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    const rows = screen.getAllByRole('menuitemradio')
    expect(rows.map(item => item.textContent)).toEqual(['Low', 'High'])
    expect(rows.map(item => item.getAttribute('aria-checked'))).toEqual(['false', 'false'])
  })

  it('labels the input capability beside each model without changing the selection id', () => {
    const directory = createSnapshotStore(state({
      groups: [{
        id: 'provider',
        name: 'Provider',
        models: [
          { id: 'text', name: 'Text', inputModalities: ['text'] },
          { id: 'vision', name: 'Vision', inputModalities: ['text', 'image'] },
        ],
      }],
      current: { provider: 'provider', model: 'text' },
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue(true)}
      t={t}
    />)

    fireEvent.click(screen.getByRole('button', { name: '选择模型，当前 Text' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    expect(screen.getByText('仅文本')).toBeTruthy()
    expect(screen.getByText('支持图片')).toBeTruthy()
    expect(screen.getByRole('menuitemradio', { name: /Vision/ }).textContent).toContain('支持图片')
  })

  it('prompts for a selection when the current model is no longer advertised', () => {
    const directory = createSnapshotStore(state({
      current: { provider: 'deepseek-official', model: 'removed-model' },
    }))
    const select = vi.fn().mockResolvedValue(true)
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
    />)

    const trigger = screen.getByRole('button', { name: '选择模型' })
    expect(trigger.textContent).toContain('选择模型')
    fireEvent.click(trigger)
    expect(screen.queryByRole('menuitem', { name: /推理等级/ })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    expect(screen.queryByText('removed-model')).toBeNull()
    expect(screen.getByRole('menuitemradio', { name: 'DeepSeek-V4-Flash' })).toBeTruthy()
  })

  it('announces a rejected selection as a transient toast and keeps the in-menu strip for loads', async () => {
    const groups = [{
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
      ],
    }]
    const directory = createSnapshotStore<ModelDirectoryState>(state({ groups }))
    const select = vi.fn(async () => {
      directory.set(state({
        groups,
        status: 'error',
        error: '无法切换模型：当前对话含有图片，DeepSeek-V4-Pro 仅支持文本。请选择“支持图片”的模型，或新建纯文本对话。',
      }))
      return false
    })
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
    />)

    fireEvent.click(screen.getByRole('button', { name: /选择模型|当前/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /DeepSeek-V4-Pro/ }))
    const toast = await screen.findByRole('alert')
    expect(toast.textContent).toContain(
      '无法切换模型：当前对话含有图片，DeepSeek-V4-Pro 仅支持文本。请选择“支持图片”的模型，或新建纯文本对话。',
    )
    // The selection failure does not render the in-menu load strip (no Retry).
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  })

  it('renders no Agent-bound control for an addressed subagent session', () => {
    const load = vi.fn()
    render(<ModelSelect
      locked={false}
      available={false}
      directory={createSnapshotStore(state())}
      load={load}
      select={vi.fn().mockResolvedValue(false)}
      t={t}
    />)

    expect(screen.queryByRole('button')).toBeNull()
    expect(load).not.toHaveBeenCalled()
  })

  it('keeps the model name reachable when the narrow composer shows only the glyph', () => {
    render(<ModelSelect
      locked={false}
      available
      directory={createSnapshotStore(state())}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue(true)}
      t={t}
    />)

    const trigger = screen.getByRole('button', { name: /选择模型/ })
    // The glyph seat is decorative — the full model identity stays on the
    // trigger's accessible name and tooltip for the icon-only collapse tier.
    expect(trigger.querySelector('[aria-hidden="true"]')).toBeTruthy()
    expect(trigger.getAttribute('title')).toBe('DeepSeek-V4-Flash · High')
    expect(trigger.getAttribute('aria-label')).toContain('DeepSeek-V4-Flash')
  })
})

describe('ModelSelect keyboard walk', () => {
  function mountOpen() {
    const select = vi.fn().mockResolvedValue(true)
    render(<ModelSelect
      locked={false}
      available
      directory={createSnapshotStore(state())}
      load={vi.fn()}
      select={select}
      t={t}
    />)
    fireEvent.click(screen.getByRole('button', { name: /选择模型/ }))
    return select
  }

  it('↑↓ walk the rows of the shown pane, wrapping, and stay open', () => {
    mountOpen()
    // The trigger holds focus while the menu opens: the first forward step
    // enters at the first cell instead of skipping it. false = preventDefault ran.
    const cells = screen.getAllByRole('menuitem')
    expect(fireEvent.keyDown(cells[0]!, { key: 'ArrowDown' })).toBe(false)
    expect(document.activeElement).toBe(cells[0])

    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    const rows = screen.getAllByRole('menuitemradio')
    expect(rows.map(row => row.textContent)).toEqual(['High', 'Max'])
    // The pane opens on its checked row, so walking starts from High.
    fireEvent.keyDown(rows[0]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[1])
    fireEvent.keyDown(rows[1]!, { key: 'ArrowDown' }) // wraps to the top
    expect(document.activeElement).toBe(rows[0])
    fireEvent.keyDown(rows[0]!, { key: 'ArrowUp' }) // wraps to the bottom
    expect(document.activeElement).toBe(rows[1])
    expect(screen.getByRole('menu')).toBeTruthy()
  })

  it('Tab settles the focused row like Enter and closes the menu', async () => {
    const select = mountOpen()
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    const rows = screen.getAllByRole('menuitemradio')
    fireEvent.keyDown(rows[0]!, { key: 'ArrowDown' }) // High → Max
    expect(fireEvent.keyDown(rows[1]!, { key: 'Tab' })).toBe(false)
    expect(select).toHaveBeenCalledWith({
      provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'max',
    })
    await waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
  })

  it('Shift+Tab leaves a drilled pane and then closes, like Escape', () => {
    mountOpen()
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    const rows = screen.getAllByRole('menuitemradio')
    expect(fireEvent.keyDown(rows[0]!, { key: 'Tab', shiftKey: true })).toBe(false)
    // Back on the drilled cell, then closed on the second press.
    const cells = screen.getAllByRole('menuitem')
    expect(document.activeElement).toBe(cells[1])
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.keyDown(cells[1]!, { key: 'Tab', shiftKey: true })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('Tab with the keyboard still on the trigger enters the menu at the value in use', () => {
    render(<ModelSelect
      locked={false}
      available
      directory={createSnapshotStore(state())}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue(true)}
      t={t}
    />)
    const trigger = screen.getByRole('button', { name: /选择模型/ })
    // A real click focuses the trigger first; jsdom's does not.
    trigger.focus()
    fireEvent.click(trigger)
    expect(fireEvent.keyDown(trigger, { key: 'Tab' })).toBe(false)
    // The root pane's first cell carries the current selection.
    const cells = screen.getAllByRole('menuitem')
    expect(document.activeElement).toBe(cells[0])
    expect(screen.getByRole('menu')).toBeTruthy()
  })

  it('a backward step from outside the list enters at the last row, and a closed menu leaves Tab native', () => {
    mountOpen()
    const [modelRow, effortRow] = screen.getAllByRole('menuitem')
    expect(fireEvent.keyDown(modelRow!, { key: 'ArrowUp' })).toBe(false)
    expect(document.activeElement).toBe(effortRow)
    const trigger = screen.getByRole('button', { name: /选择模型/ })
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(fireEvent.keyDown(trigger, { key: 'Tab' })).toBe(true)
  })

  it('hands a drilled pane the focus its unmounted cell left behind, on the value in use', () => {
    mountOpen()
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    const rows = screen.getAllByRole('menuitemradio')
    expect(rows[0]!.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(rows[0])
    // The walk continues from there.
    fireEvent.keyDown(rows[0]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[1])
  })

  it('keeps the card navigable when a pane has no rows, and leaves a retry its Tab', () => {
    const load = vi.fn()
    const directory = createSnapshotStore<ModelDirectoryState>(state({
      groups: [], failures: [], status: 'error', error: 'catalog down',
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={load}
      select={vi.fn().mockResolvedValue(true)}
      t={t}
    />)
    const trigger = screen.getByRole('button', { name: /选择模型/ })
    // A real click focuses the trigger first; jsdom's does not.
    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    // The search row stays hidden when there is nothing to filter.
    expect(screen.queryByRole('searchbox')).toBeNull()
    // No rows to hand the keyboard to: the trigger keeps it, so the card's
    // keys still reach the menu.
    expect(document.activeElement).toBe(trigger)

    const retry = screen.getByRole('button', { name: '重试' })
    expect(fireEvent.mouseDown(retry)).toBe(false)
    fireEvent.click(retry)
    // Mount, open, and the retry click each run one load.
    expect(load).toHaveBeenCalledTimes(3)
    expect(fireEvent.keyDown(trigger, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(retry)
    // A control that is not a row keeps the browser's traversal.
    expect(fireEvent.keyDown(retry, { key: 'Tab' })).toBe(true)
    // Escape still backs out of the pane and then closes the card.
    fireEvent.keyDown(retry, { key: 'Escape' })
    // Back on the root pane, whose only cell remains (no model means no effort row).
    const cell = screen.getAllByRole('menuitem')[0]!
    fireEvent.keyDown(cell, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('lets Tab leave an empty initial catalog and reach Retry after a load error', () => {
    const initial = state({ current: null, groups: [], failures: [], status: 'loading', error: null })
    const directory = createSnapshotStore<ModelDirectoryState>(initial)
    render(<ModelSelect locked={false} available directory={directory} load={vi.fn()} select={vi.fn()} t={t} />)
    const trigger = screen.getByRole('button', { name: /选择模型/ })
    fireEvent.click(trigger)
    expect(fireEvent.keyDown(trigger, { key: 'Tab' })).toBe(true)
    act(() => { directory.set({ ...initial, status: 'error', error: 'catalog down' }) })
    expect(fireEvent.keyDown(trigger, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '重试' }))
  })

  it('drills into the model list on the selected model', () => {
    mountOpen()
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    const rows = screen.getAllByRole('menuitemradio')
    expect(rows[0]!.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(rows[0])
  })

  it('Escape returns to the root pane with the keyboard on the cell that drilled in', () => {
    mountOpen()
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    const rows = screen.getAllByRole('menuitemradio')
    fireEvent.keyDown(rows[0]!, { key: 'Escape' })
    // The root pane is back with its two cells.
    const cells = screen.getAllByRole('menuitem')
    // Back on the drilled cell, so the next keystroke still reaches the menu.
    expect(document.activeElement).toBe(cells[1])
    expect(screen.getByRole('menu')).toBeTruthy()
    // A second Escape closes back to the trigger.
    fireEvent.keyDown(cells[1]!, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('Escape from the model list lands back on the model cell', () => {
    mountOpen()
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    fireEvent.keyDown(screen.getAllByRole('menuitemradio')[0]!, { key: 'Escape' })
    const cells = screen.getAllByRole('menuitem')
    expect(document.activeElement).toBe(cells[0])
  })

  it('a pane whose rows mark no current value opens on its first row', () => {
    // The session runs a model the catalog no longer lists: no row is checked.
    render(<ModelSelect
      locked={false}
      available
      directory={createSnapshotStore(state({ current: { provider: 'gone', model: 'gone' } }))}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue(true)}
      t={t}
    />)
    fireEvent.click(screen.getByRole('button', { name: /选择模型/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    const rows = screen.getAllByRole('menuitemradio')
    expect(rows.every(row => row.getAttribute('aria-checked') === 'false')).toBe(true)
    expect(document.activeElement).toBe(rows[0])
  })
})

describe('ModelSelect mount-load resilience', () => {
  it('retries a transport rejection through the actual model directory', async () => {
    vi.useFakeTimers()
    const value = state()
    let calls = 0
    const client = new InProcessApiClient({ fetch: async (_url, init) => {
      calls += 1
      if (calls === 1) throw new TypeError('Synthetic failed model delivery')
      if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body')
      const request = JSON.parse(init.body) as { rpcId: string }
      return Response.json({ type: 'server-response', rpcId: request.rpcId, result: { ok: true,
        value: { current: value.current, routable: true, groups: value.groups, failures: [] },
      } })
    } })
    const directory = new ModelDirectory(client.sessions, 'synthetic-model-retry' as never, () => true)
    const requests: Promise<unknown>[] = []
    const load = (): void => { requests.push(directory.load().catch((error: unknown) => error)) }
    try {
      render(<ModelSelect locked={false} available directory={directory.store} load={load}
        select={vi.fn().mockResolvedValue(false)} t={t} />)
      await act(async () => { await requests[0] })
      expect(directory.store.getSnapshot().status).toBe('error')
      expect(calls).toBe(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000)
        await requests[1]
      })
      expect(calls).toBe(2)
      expect(directory.store.getSnapshot().status).toBe('ready')
      const trigger = screen.getByRole('button', { name: '选择模型，当前 DeepSeek-V4-Flash，推理等级 High' })
      expect(trigger.getAttribute('aria-busy')).toBe('false')
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      await act(async () => { await vi.advanceTimersByTimeAsync(12_000) })
      expect(calls).toBe(2)
    } finally {
      directory.dispose()
      await Promise.all(requests)
      vi.useRealTimers()
    }
  })

  it('labels a loading trigger instead of the bare fallback', () => {
    const directory = createSnapshotStore(state({ current: null, status: 'loading' }))
    render(<ModelSelect locked={false} available directory={directory} load={vi.fn()} select={vi.fn().mockResolvedValue(true)} t={t} />)
    const trigger = screen.getByRole('button', { name: '选择模型' })
    expect(trigger.textContent).toContain('模型加载中…')
    expect(trigger.textContent).not.toContain('选择模型')
    expect(trigger.getAttribute('aria-busy')).toBe('true')
  })

  it('auto-retries a failed mount-time load with backoff until it succeeds', async () => {
    vi.useFakeTimers()
    try {
      const directory = createSnapshotStore(state({ current: null, status: 'idle' }))
      let calls = 0
      const load = vi.fn(() => {
        calls += 1
        directory.update((s) => {
          if (calls <= 3) {
            s.status = 'error'
            s.error = 'catalog unavailable'
          } else {
            s.status = 'ready'
            s.current = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
          }
        })
      })
      render(<ModelSelect locked={false} available directory={directory} load={load} select={vi.fn().mockResolvedValue(true)} t={t} />)
      expect(calls).toBe(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(calls).toBe(2)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      expect(calls).toBe(3)
      await act(async () => { await vi.advanceTimersByTimeAsync(8_000) })
      expect(calls).toBe(4)
      expect(screen.getByRole('button', { name: '选择模型，当前 DeepSeek-V4-Flash，推理等级 High' })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops retrying after the backoff schedule is exhausted', async () => {
    vi.useFakeTimers()
    try {
      const directory = createSnapshotStore(state({ current: null, status: 'idle' }))
      let calls = 0
      const load = vi.fn(() => {
        calls += 1
        directory.update((s) => { s.status = 'error'; s.error = 'catalog unavailable' })
      })
      render(<ModelSelect locked={false} available directory={directory} load={load} select={vi.fn().mockResolvedValue(true)} t={t} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(8_000) })
      expect(calls).toBe(4)
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(calls).toBe(4)
      expect(screen.queryByRole('button', { name: /选择模型，当前/ })).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
