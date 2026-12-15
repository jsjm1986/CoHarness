// @vitest-environment jsdom
/**
 * The three conversation-adjacent surfaces: the General-settings row naming the
 * default for later sessions, the new-session chip naming the next one's, and
 * the session header's read-only label. The split is the host's rule — a
 * session's history is produced under its preset's tools, so the choice is
 * only ever offered before one starts.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { HostDescriptionSource } from '@deepseek-ai/dsh-client-connection/client'
import { AgentPresetLabel } from '../src/client/AgentPresetLabel.tsx'
import type { AgentPresetLabelProps } from '../src/client/AgentPresetLabel.tsx'
import { AgentPresetRow } from '../src/client/AgentPresetRow.tsx'
import type { AgentPresetRowProps } from '../src/client/AgentPresetRow.tsx'
import { AgentPresetSeat } from '../src/client/AgentPresetSeat.tsx'
import type { AgentPresetSeatProps } from '../src/client/AgentPresetSeat.tsx'
import type { AgentPresetSettingsState } from '../src/client/settings-store.ts'
import { AgentPresetSeatController, type AgentPresetSeatState } from '../src/client/seat-store.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

type Host = ReturnType<HostDescriptionSource['getSnapshot']>
const connected: Host = { version: 'test', cwd: '/', home: '/', attachedSessions: 0, canOpenPath: false }

const ROW_READY: AgentPresetSettingsState = {
  status: 'ready',
  error: null,
  writable: true,
  currentValue: 'standard',
  // `mine` deliberately names itself nothing: the row must fall back to the
  // id for a preset whose author wrote no metadata.
  options: [{ id: 'standard', trust: 'system', name: '标准模式' }, { id: 'mine', trust: 'user' }],
}

const SEAT_READY: AgentPresetSeatState = {
  showPicker: true,
  current: 'standard',
  options: [
    { id: 'standard', trust: 'system', name: '标准模式', description: '完整的编码 agent。' },
    { id: 'mine', trust: 'user' },
  ],
  busy: false,
  error: null,
  introduce: false,
}

function renderRow(state: Partial<AgentPresetSettingsState> = {}) {
  const store = createSnapshotStore<AgentPresetSettingsState>({ ...ROW_READY, ...state })
  const actions = { load: vi.fn(() => Promise.resolve()), select: vi.fn(() => Promise.resolve()) }
  render(<AgentPresetRow {...({
    ...actions,
    useAgentPreset: bindSnapshotSelector(store),
    t: (key: keyof typeof en) => en[key],
  } as never as AgentPresetRowProps)} />)
  return actions
}

const t: AgentPresetSeatProps['t'] = (key, params) => {
  const template = en[key as keyof typeof en] ?? key
  return params === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

function renderSeat(state: Partial<AgentPresetSeatState> = {}, developerTools = true) {
  const store = createSnapshotStore<AgentPresetSeatState>({ ...SEAT_READY, ...state })
  const devTools = createSnapshotStore(developerTools)
  const host = createSnapshotStore<Host>(connected)
  const actions = {
    load: vi.fn(() => Promise.resolve()),
    select: vi.fn(() => Promise.resolve()),
    dismissRefusal: vi.fn(),
    introduced: vi.fn(),
  }
  render(<AgentPresetSeat {...({
    ...actions,
    useAgentPresetSeat: bindSnapshotSelector(store),
    useDeveloperTools: bindSnapshotSelector(devTools),
    usePresetHost: bindSnapshotSelector(host),
    t,
  } as Partial<AgentPresetSeatProps> as AgentPresetSeatProps)} />)
  return { ...actions, store, devTools }
}

function renderLabel(
  summary: { blank: boolean; agentPreset?: string } | undefined,
  roster: Partial<AgentPresetSettingsState> = {},
) {
  // The chip and the label read the same roster, metadata included.
  const store = createSnapshotStore<AgentPresetSettingsState>({
    ...ROW_READY, options: SEAT_READY.options, ...roster,
  })
  const sessions = createSnapshotStore({ byId: summary === undefined ? {} : { s1: summary } })
  const load = vi.fn(() => Promise.resolve())
  const view = render(<AgentPresetLabel {...({
    load,
    sessionId: 's1',
    useSessions: bindSnapshotSelector(sessions),
    useAgentPresets: bindSnapshotSelector(store),
    t: (key: keyof typeof en) => en[key],
  } as never as AgentPresetLabelProps)} />)
  return { load, view }
}

describe('the General-settings row', () => {
  it('reads the roster once and shows the current default', async () => {
    const actions = renderRow()

    await waitFor(() => { expect(actions.load).toHaveBeenCalledTimes(1) })
    expect(screen.getByRole('button').textContent).toContain(en.presetStandardName)
  })

  it('marks a locally authored option as local', () => {
    renderRow()

    fireEvent.click(screen.getByRole('button'))

    // A local preset is exactly as privileged as the plugins it names, so the
    // list says which rows are local rather than presenting all as vetted.
    expect(screen.getByText(`mine · ${en.userTrust}`)).toBeTruthy()
    // The shipped one carries no marker; only local rows are called out.
    expect(screen.getAllByText(en.presetStandardName)).toHaveLength(2)
  })

  it('falls back to the id for a preset that published no name', () => {
    renderRow({
      currentValue: 'mine',
      options: [
        { id: 'standard', trust: 'system', name: '标准模式' },
        { id: 'bare', trust: 'system' },
        { id: 'mine', trust: 'user' },
        { id: 'ours', trust: 'user', name: '团队模式' },
      ],
    })

    // The trigger names the preset; with no metadata the id is all there is.
    expect(screen.getByRole('button').textContent).toContain('mine')

    fireEvent.click(screen.getByRole('button'))

    // A locally authored preset is marked whether or not it named itself.
    expect(screen.getByText(`团队模式 · ${en.userTrust}`)).toBeTruthy()
    expect(screen.getByText(`mine · ${en.userTrust}`)).toBeTruthy()
    // A shipped preset with no metadata is listed by id and carries no mark.
    expect(screen.getByText('bare')).toBeTruthy()
  })

  it('shows the selected id until a stale roster contains it', () => {
    renderRow({ currentValue: 'arriving', options: [] })

    expect(screen.getByRole('button').textContent).toContain('arriving')
  })

  it('writes the picked preset and closes the menu', () => {
    const actions = renderRow()
    fireEvent.click(screen.getByRole('button'))

    fireEvent.click(screen.getByText(`mine · ${en.userTrust}`))

    expect(actions.select).toHaveBeenCalledWith('mine')
    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false')
  })

  it('closes on an outside dismissal', () => {
    renderRow()
    fireEvent.click(screen.getByRole('button'))

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false')
  })

  it('says it is loading before the roster answers', () => {
    renderRow({ status: 'loading', currentValue: '' })

    expect(screen.getByRole('button').textContent).toContain(en.loading)
    expect(screen.getByRole('button')).toHaveProperty('disabled', true)
  })

  it('shows a failure in place of the description', () => {
    renderRow({ error: 'roster unavailable' })

    expect(screen.getByRole('alert').textContent).toBe('roster unavailable')
  })

  it('renders nothing when the deployment composes no presets', () => {
    const { container } = render(<AgentPresetRow {...({
      load: vi.fn(() => Promise.resolve()),
      select: vi.fn(() => Promise.resolve()),
      useAgentPreset: bindSnapshotSelector(
        createSnapshotStore<AgentPresetSettingsState>({ ...ROW_READY, status: 'unavailable', options: [] })),
      t: (key: keyof typeof en) => en[key],
    } as never as AgentPresetRowProps)} />)

    expect(container.firstChild).toBeNull()
  })

  it('closes and locks the menu when the settings turn read-only', () => {
    const store = createSnapshotStore<AgentPresetSettingsState>(ROW_READY)
    render(<AgentPresetRow {...({
      load: vi.fn(() => Promise.resolve()),
      select: vi.fn(() => Promise.resolve()),
      useAgentPreset: bindSnapshotSelector(store),
      t: (key: keyof typeof en) => en[key],
    } as never as AgentPresetRowProps)} />)
    fireEvent.click(screen.getByRole('button'))

    act(() => { store.set({ ...ROW_READY, writable: false }) })

    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByRole('button')).toHaveProperty('disabled', true)
  })
})

describe('the new-session chip', () => {
  function recoveringSeat(online = true) {
    const host = createSnapshotStore<Host>(online ? connected : undefined)
    const devTools = createSnapshotStore(true)
    const list = vi.fn().mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue({
      ok: true,
      value: {
        presets: [{ id: 'standard', trust: 'system', isDefault: true }, { id: 'minimal', trust: 'system' }],
        modeSelectionEnabled: true,
      },
    })
    const controller = new AgentPresetSeatController({ agentPresets: { list } } as never, () => undefined)
    render(<AgentPresetSeat {...({
      useAgentPresetSeat: bindSnapshotSelector(controller.store),
      useDeveloperTools: bindSnapshotSelector(devTools),
      usePresetHost: bindSnapshotSelector(host),
      load: () => controller.load(),
      select: (id: string) => controller.select(id),
      t,
    } as Partial<AgentPresetSeatProps> as AgentPresetSeatProps)} />)
    return { host, devTools, list, controller }
  }

  it('recovers a failed first roster read on reconnect without reopening the new session', async () => {
    const { host, list, controller } = recoveringSeat()
    await waitFor(() => { expect(controller.store.getSnapshot().error).toBe('connection lost') })
    act(() => { host.set(undefined) })
    expect(list).toHaveBeenCalledTimes(1)
    act(() => { host.set({ ...connected }) })
    expect(await screen.findByRole('button', { name: en.presetStandardName })).toBeTruthy()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('offers a retry for an unreadable roster and restores a working picker', async () => {
    const { list } = recoveringSeat()
    fireEvent.click(await screen.findByRole('button', { name: 'Retry loading Agent presets' }))
    fireEvent.click(await screen.findByRole('button', { name: en.presetStandardName }))
    fireEvent.click(screen.getByText(en.presetMinimalName))
    expect(screen.getByRole('button', { name: en.presetMinimalName })).toBeTruthy()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('waits for the first handshake and keeps retry gated by connectivity and coding view', async () => {
    const { host, devTools, list } = recoveringSeat(false)
    expect(list).not.toHaveBeenCalled()
    expect(screen.queryByRole('button')).toBeNull()
    act(() => { host.set(connected) })
    const retry = await screen.findByRole('button', { name: en.retrySeat })
    expect(retry.title).toBe(en.error)
    act(() => { host.set(undefined) })
    expect(retry).toHaveProperty('disabled', true)
    act(() => { devTools.set(false) })
    act(() => { host.set({ ...connected }) })
    expect(list).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button')).toBeNull()
    act(() => { devTools.set(true) })
    expect(await screen.findByRole('button', { name: en.presetStandardName })).toBeTruthy()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('ignores an earlier connection’s late response after the new host offers presets', async () => {
    const { host, list } = recoveringSeat(false)
    const old = Promise.withResolvers<unknown>()
    list.mockReset().mockReturnValueOnce(old.promise).mockResolvedValueOnce({
      ok: true, value: { presets: [{ id: 'minimal', trust: 'system', isDefault: true }], modeSelectionEnabled: true },
    })
    act(() => { host.set(connected) })
    act(() => { host.set({ ...connected, version: 'next' }) })
    expect(await screen.findByRole('button', { name: en.presetMinimalName })).toBeTruthy()
    await act(async () => {
      old.resolve({ ok: true, value: { presets: [], modeSelectionEnabled: false } })
      await old.promise
    })
    expect(screen.getByRole('button', { name: en.presetMinimalName })).toBeTruthy()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it.each([true, false])('does not offer retry for a previously empty roster with picker policy %s', (showPicker) => {
    renderSeat({ showPicker, options: [], current: '', error: 'temporarily offline' })
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('reads the roster once and shows the staged preset by name', async () => {
    const actions = renderSeat()

    await waitFor(() => { expect(actions.load).toHaveBeenCalledTimes(1) })
    expect(screen.getByRole('button').textContent).toContain(en.presetStandardName)
    expect(screen.getByRole('button').getAttribute('title')).toBe(en.seatHint)
  })

  it('offers each preset with what it is for', () => {
    renderSeat()

    fireEvent.click(screen.getByRole('button'))

    // The id alone never said what a preset does; the description is the
    // whole reason a preset can publish metadata at all.
    expect(screen.getByText(en.presetStandardDescription)).toBeTruthy()
    // A preset that published none still reads as a row, with its id standing
    // in for the name.
    expect(screen.getByText(en.noDescription)).toBeTruthy()
    expect(screen.getByText('mine')).toBeTruthy()
  })

  it('falls back to the id when the staged preset published no name', () => {
    renderSeat({ current: 'mine' })

    expect(screen.getByRole('button').textContent).toContain('mine')
  })

  it('shows the staged id until a stale roster contains it', () => {
    renderSeat({ current: 'arriving' })

    expect(screen.getByRole('button').textContent).toContain('arriving')
  })

  it('stages the picked preset and closes the menu', () => {
    const actions = renderSeat()
    fireEvent.click(screen.getByRole('button'))

    fireEvent.click(screen.getByText('mine'))

    expect(actions.select).toHaveBeenCalledWith('mine')
    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false')
  })

  it('disables the trigger while a switch is in flight', () => {
    renderSeat({ busy: true })

    expect(screen.getByRole('button')).toHaveProperty('disabled', true)
  })

  it('shows a refused switch on the trigger', () => {
    renderSeat({ error: 'session has already started' })

    expect(screen.getByRole('button').getAttribute('title')).toBe('session has already started')
  })

  it('announces a refused switch in a banner naming the preset', () => {
    renderSeat({ error: { preset: { id: 'mine', trust: 'user', name: 'My preset' }, reason: 'no adapter' } })

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe('Could not switch to My preset: no adapter')
    // The reason also stays on the trigger while the banner plays.
    expect(screen.getByRole('button').getAttribute('title')).toBe('no adapter')
  })

  it('keeps a refusal banner when the chip itself is hidden', () => {
    renderSeat({ error: { preset: { id: 'mine', trust: 'user' }, reason: 'failed to mount' } }, false)

    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe('Could not switch to mine: failed to mount')
  })

  it('dismisses the banner through the controller once it finishes', () => {
    vi.useFakeTimers()
    const refusal = { preset: { id: 'mine', trust: 'user' as const }, reason: 'failed to mount' }
    const actions = renderSeat({ error: refusal })

    act(() => { vi.advanceTimersByTime(60_000) })

    expect(actions.dismissRefusal).toHaveBeenCalledWith(refusal)
    vi.useRealTimers()
  })

  it('replays the banner when the same preset is refused again', () => {
    const { store } = renderSeat({ error: { preset: { id: 'mine', trust: 'user' }, reason: 'first' } })
    const first = screen.getByRole('alert').textContent

    act(() => {
      store.set({ ...SEAT_READY, error: { preset: { id: 'mine', trust: 'user' }, reason: 'second' } })
    })

    expect(screen.getByRole('alert').textContent).not.toBe(first)
    expect(screen.getByRole('alert').textContent).toContain('second')
  })

  it('renders nothing before the roster arrives or when there is none', () => {
    const empty = renderSeat({ options: [] })
    expect(empty).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    cleanup()

    renderSeat({ current: '' })
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('loads the seat only while developer tools permit the control and refreshes when shown again', () => {
    const { devTools, load } = renderSeat({}, false)
    expect(screen.queryByRole('button')).toBeNull()
    expect(load).not.toHaveBeenCalled()
    act(() => { devTools.set(true) })
    expect(screen.queryByRole('button')).not.toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
    act(() => { devTools.set(false) })
    expect(screen.queryByRole('button')).toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
    act(() => { devTools.set(true) })
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('closes on an outside dismissal', () => {
    renderSeat()
    fireEvent.click(screen.getByRole('button'))

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false')
  })

  it('closes itself when the picker preference turns off', () => {
    const seat = renderSeat()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('true')

    act(() => { seat.store.set({ ...SEAT_READY, showPicker: false }) })

    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('the chip introduce cue', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  /** Character spans carry inline animation delays; nothing else does. */
  function delayedChars(): HTMLElement[] {
    return Array.from(screen.getByRole('button').querySelectorAll<HTMLElement>('[style]'))
  }

  it('reveals a long Latin name inside the shared window, then acknowledges', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    vi.useFakeTimers()
    const actions = renderSeat({
      current: 'creator',
      options: [{ id: 'creator', trust: 'user', name: 'CreatorMode' }],
      introduce: true,
    })

    // Eleven characters split the 200ms window into 20ms steps, where the
    // fixed 40ms tick would have doubled the run for a Latin name.
    const chars = delayedChars()
    expect(chars.map(span => span.textContent).join('')).toBe('CreatorMode')
    expect(chars[0]!.style.animationDelay).toBe('150ms')
    expect(chars[1]!.style.animationDelay).toBe('170ms')
    expect(chars[10]!.style.animationDelay).toBe('350ms')

    // 150 delay + 200 window + 400 fade: acknowledged only once the last
    // character has settled, and the label is plain text again after.
    act(() => { vi.advanceTimersByTime(749) })
    expect(actions.introduced).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(actions.introduced).toHaveBeenCalledTimes(1)
    expect(delayedChars()).toHaveLength(0)
  })

  it('keeps the per-tick cap for a short CJK name', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    vi.useFakeTimers()
    renderSeat({
      current: 'creator',
      options: [{ id: 'creator', trust: 'user', name: '创造模式' }],
      introduce: true,
    })

    // Four characters fit under the window, so the 40ms tick applies as-is.
    const chars = delayedChars()
    expect(chars).toHaveLength(4)
    expect(chars[1]!.style.animationDelay).toBe('190ms')
    expect(chars[3]!.style.animationDelay).toBe('270ms')
  })

  it('starts a one-character name with no stagger at all', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    vi.useFakeTimers()
    const actions = renderSeat({
      current: 'creator',
      options: [{ id: 'creator', trust: 'user', name: 'C' }],
      introduce: true,
    })

    expect(delayedChars()[0]!.style.animationDelay).toBe('150ms')
    act(() => { vi.advanceTimersByTime(550) })
    expect(actions.introduced).toHaveBeenCalledTimes(1)
  })

  it('skips the run under reduced motion and acknowledges at once', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))
    const actions = renderSeat({ introduce: true })

    expect(actions.introduced).toHaveBeenCalledTimes(1)
    expect(delayedChars()).toHaveLength(0)
  })

  it('acknowledges an empty staged name without arming a run', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    const actions = renderSeat({
      current: 'creator',
      options: [{ id: 'creator', trust: 'user', name: '' }],
      introduce: true,
    })

    expect(actions.introduced).toHaveBeenCalledTimes(1)
    expect(delayedChars()).toHaveLength(0)
  })
})

describe('the session-header label', () => {
  it('names the preset the session runs, and never offers a switch', async () => {
    const { load } = renderLabel({ blank: false, agentPreset: 'standard' })

    await waitFor(() => { expect(load).toHaveBeenCalledTimes(1) })
    // A control here would promise a switch the host refuses outright.
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByTitle(en.presetStandardDescription).textContent).toBe(en.presetStandardName)
  })

  it('falls back to the id, and to the generic hint, when metadata is absent', () => {
    renderLabel({ blank: true, agentPreset: 'mine' })

    expect(screen.getByTitle(en.headerHint).textContent).toBe('mine')
  })

  it('shows the id until the roster resolves it', () => {
    renderLabel({ blank: false, agentPreset: 'standard' }, { options: [] })

    // The session's own summary is the authority on which preset it runs; the
    // roster only supplies the display name, and its arrival is a later frame.
    expect(screen.getByTitle(en.headerHint).textContent).toBe('standard')
  })

  it('renders nothing, and reads no roster, when the session records no preset', async () => {
    const absent = renderLabel({ blank: true })
    expect(absent.view.container.firstChild).toBeNull()
    cleanup()

    // A session the list has not caught up to is the same answer: a deployment
    // that composes no presets must not pay for a roster read per header.
    const unknown = renderLabel(undefined)
    expect(unknown.view.container.firstChild).toBeNull()
    await act(async () => { await Promise.resolve() })
    expect(absent.load).not.toHaveBeenCalled()
    expect(unknown.load).not.toHaveBeenCalled()
  })
})
