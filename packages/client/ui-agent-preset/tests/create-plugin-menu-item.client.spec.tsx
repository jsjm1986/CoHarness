// @vitest-environment jsdom
import { useState, type ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore, type SessionId, type SessionListState, type SessionSummary } from '@deepseek-ai/dsh-client-runtime/client'
import { Menu, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import { CreatePluginMenuItem, PluginFromChat } from '../src/client/CreatePluginMenuItem.tsx'
import type { AgentPresetSettingsState } from '../src/client/settings-store.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)
const translations: ReadonlyMap<string, string> = new Map(Object.entries(en))

const ROSTER: AgentPresetSettingsState = {
  status: 'ready',
  error: null,
  writable: true,
  currentValue: 'standard',
  options: [{ id: 'standard', trust: 'system' }, { id: 'cordis', trust: 'system' }],
}

function view(roster: Partial<AgentPresetSettingsState> = {}, inMenu = false) {
  const agentPresets = createSnapshotStore<AgentPresetSettingsState>({ ...ROSTER, ...roster })
  const calls: string[] = []
  const startCreatorDraft = vi.fn(() => { calls.push('start') })
  const onDismiss = vi.fn(() => { calls.push('dismiss') })
  const load = vi.fn(async () => {})
  const props = {
    t: (key: keyof typeof en) => translations.get(key) ?? key,
    useAgentPresets: bindSnapshotSelector(agentPresets),
    load, startCreatorDraft, onDismiss,
  } as never as ComponentProps<typeof CreatePluginMenuItem>
  function TestMenu() {
    const [open, setOpen] = useState(true)
    return <Menu open={open} items={[]} autoFocus onClose={() => { setOpen(false) }}
      anchor={<button type="button">Add plugin</button>}>
      <MenuItemButton onSelect={() => {}}>Install a third-party plugin</MenuItemButton>
      <CreatePluginMenuItem {...props} onDismiss={() => { onDismiss(); setOpen(false) }} />
    </Menu>
  }
  render(inMenu ? <TestMenu /> : <CreatePluginMenuItem {...props} />)
  return { agentPresets, load, startCreatorDraft, onDismiss, calls }
}

function item(): HTMLElement {
  return screen.getByRole('menuitem', { name: new RegExp(en.createPlugin) })
}

describe('Creator draft from a conversation', () => {
  type Props = ComponentProps<typeof PluginFromChat>
  const sessionId = 'chosen' as SessionId
  const row: SessionSummary = { id: sessionId, displayTitle: 'Chosen', blank: false, running: false, updatedAt: 1 }

  function chat(source: SessionSummary | undefined, createDraft = vi.fn<Props['createDraft']>()) {
    const setOpen = vi.fn()
    const current = 'other' as SessionId
    const sessions = createSnapshotStore<SessionListState>({
      current, ids: source ? [current, sessionId] : [current], archivedById: {},
      byId: { [current]: { ...row, id: current }, ...(source && { [sessionId]: source }) },
      phase: 'ready', state: 'idle', error: null, currentAddress: undefined,
      subagentsByParent: {}, jobsBySession: {}, observedJobs: {},
    })
    const props: Partial<Props> = {
      sessionId, createDraft, useSessions: bindSnapshotSelector(sessions),
      useMenuOpenState: () => [true, setOpen], t: key => translations.get(key) ?? key,
    }
    render(<PluginFromChat {...props as Props} />)
    return { createDraft, setOpen }
  }

  it.each([undefined, { ...row, blank: true }, { ...row, origin: 'subagent' as const },
    { ...row, executionRestriction: 'recovery-read-only' as const }])('hides the action for an ineligible row %j', (source) => {
    const { createDraft } = chat(source)
    expect(screen.queryByRole('menuitem')).toBeNull()
    expect(createDraft).not.toHaveBeenCalled()
  })

  it('keeps the menu open for a retry, then closes after preparing the chosen conversation', async () => {
    const draft = Promise.withResolvers<undefined>()
    const { createDraft, setOpen } = chat(row, vi.fn<Props['createDraft']>()
      .mockReturnValueOnce(draft.promise).mockResolvedValueOnce(undefined))
    fireEvent.click(screen.getByRole('menuitem', { name: en.pluginFromChat }))
    const busy = screen.getByRole('menuitem', { name: en.creating })
    expect(busy).toHaveProperty('disabled', true)
    fireEvent.click(busy)
    expect(createDraft).toHaveBeenCalledTimes(1)
    await act(async () => { draft.reject(new Error('offline')) })
    expect(setOpen).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: en.pluginDraftFailed })) })
    expect(createDraft.mock.calls).toEqual([[sessionId], [sessionId]])
    expect(setOpen).toHaveBeenCalledExactlyOnceWith(false)
  })

  it('keeps the menu visible with a disabled explanation when Creator is unavailable', async () => {
    const { setOpen } = chat(row, vi.fn<Props['createDraft']>().mockResolvedValue('unavailable'))
    await act(async () => { fireEvent.click(screen.getByRole('menuitem')) })
    expect(screen.getByRole('menuitem', { name: en.pluginDraftUnavailable })).toHaveProperty('disabled', true)
    expect(setOpen).not.toHaveBeenCalled()
  })
})

describe('Create plugin menu item', () => {
  it('explains Creator and dismisses the menu before starting it exactly once', () => {
    const actions = view({}, true)
    expect(actions.load).toHaveBeenCalledOnce()
    expect(item().textContent).toContain(en.createPluginDescription)
    expect(actions.startCreatorDraft).not.toHaveBeenCalled()
    fireEvent.click(item())
    expect(actions.calls).toEqual(['dismiss', 'start'])
  })

  it('supports keyboard selection through the shared menu and closes before navigation', () => {
    const actions = view({}, true)
    const trigger = item()
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'Tab' })
    expect(actions.calls).toEqual(['dismiss', 'start'])
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it.each(['idle', 'loading', 'error', 'unavailable'] as const)('keeps a disabled entry while the roster is %s', (status) => {
    const actions = view({ status })
    expect(item()).toHaveProperty('disabled', true)
    const description = status === 'idle' || status === 'loading' ? en.createPluginChecking : en.createPluginUnavailable
    expect(item().textContent).toContain(description)
    fireEvent.click(item())
    expect(actions.calls).toEqual([])
  })

  it('disables the same entry when Creator leaves the roster', () => {
    const actions = view()
    const original = item()
    act(() => { actions.agentPresets.set({ ...ROSTER, options: [{ id: 'standard', trust: 'system' }] }) })
    expect(item()).toBe(original)
    expect(item()).toHaveProperty('disabled', true)
    expect(item().textContent).toContain(en.createPluginMissing)
    fireEvent.click(item())
    expect(actions.calls).toEqual([])
  })

  it('keeps the same second menu item through ready, loading, and ready states', () => {
    const actions = view({}, true)
    const menu = screen.getByRole('menu')
    const before = screen.getAllByRole('menuitem')
    const original = item()
    expect(before[1]).toBe(original)
    expect(original).toHaveProperty('disabled', false)

    act(() => { actions.agentPresets.set({ ...actions.agentPresets.getSnapshot(), status: 'loading' }) })
    expect(screen.getByRole('menu')).toBe(menu)
    expect(screen.getAllByRole('menuitem')).toEqual(before)
    expect(item()).toBe(original)
    expect(original).toHaveProperty('disabled', true)
    expect(original.textContent).toContain(en.createPluginChecking)
    fireEvent.click(original)
    expect(actions.calls).toEqual([])

    act(() => { actions.agentPresets.set({ ...actions.agentPresets.getSnapshot(), status: 'ready' }) })
    expect(screen.getByRole('menu')).toBe(menu)
    expect(screen.getAllByRole('menuitem')).toEqual(before)
    expect(item()).toBe(original)
    expect(original).toHaveProperty('disabled', false)
    expect(original.textContent).toContain(en.createPluginDescription)
    fireEvent.click(original)
    expect(actions.calls).toEqual(['dismiss', 'start'])
  })
})
