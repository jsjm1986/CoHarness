// @vitest-environment jsdom
/** Terminal startup, title editing and xterm's screen lifetime. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { ITheme } from '@xterm/xterm'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { TerminalViewState } from '@deepseek-ai/dsh-api-terminal-controller/client'
import type { WebTerminalId } from '@deepseek-ai/dsh-api-terminal-controller/types'
import { TerminalBody, type TerminalBodyProps } from '../src/client/terminal.tsx'
import { LazyTerminalBody } from '../src/client/LazyTerminalBody.tsx'
import { TerminalTitle, TerminalRenameItem } from '../src/client/TerminalTitle.tsx'
import { en, zh } from '../src/client/locales.ts'

const fake = vi.hoisted(() => ({
  terminals: [] as FakeTerminal[],
  dimensions: { cols: 120, rows: 40 } as { cols: number; rows: number } | undefined,
}))
class FakeTerminal {
  options: { disableStdin?: boolean; theme?: ITheme; fontFamily?: string; fontSize?: number }
  textarea: HTMLTextAreaElement | undefined = document.createElement('textarea')
  /** Every data subscriber; the emulator sends each delivery to all of them. */
  readonly dataListeners: ((data: string) => void)[] = []
  /** Text the emulator sends while handling an input event, as its own textarea handler does. */
  synchronousInput: string | undefined
  readonly disposeInput = vi.fn()
  readonly parser = { registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })) }
  renderFrame: (() => void) | undefined
  readonly disposeRender = vi.fn(() => { this.renderFrame = undefined })
  readonly onRender = vi.fn((listener: () => void) => {
    this.renderFrame = listener
    return { dispose: this.disposeRender }
  })
  readonly resize = vi.fn()
  readonly reset = vi.fn()
  readonly focus = vi.fn()
  readonly dispose = vi.fn()
  readonly write = vi.fn((_data: string, callback: () => void) => { callback() })
  readonly loadAddon = vi.fn()
  selectionText = ''
  getSelection: (() => string) | undefined = () => this.selectionText
  bufferLines: string[] = []
  readonly buffer = {
    active: {
      get length() { return 0 },
      getLine: (_i: number) => undefined as { translateToString: (trim?: boolean) => string } | undefined,
    },
  }
  constructor(options: object) {
    this.options = options
    this.buffer = {
      active: {
        get length() { return self.bufferLines.length },
        getLine: (index: number) => index < self.bufferLines.length ? { translateToString: () => self.bufferLines[index]! } : undefined,
      },
    }
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this
    fake.terminals.push(this)
  }
  open(node: HTMLElement) {
    node.appendChild(this.textarea!)
    // xterm registers this listener when it opens, before the component wires its own.
    this.textarea!.addEventListener('input', () => { if (this.synchronousInput !== undefined) this.emitData(this.synchronousInput) })
  }
  onData(listener: (data: string) => void) {
    this.dataListeners.push(listener)
    return {
      dispose: () => {
        const index = this.dataListeners.indexOf(listener)
        if (index >= 0) this.dataListeners.splice(index, 1)
        this.disposeInput()
      },
    }
  }
  /** A delivery from the emulator, or its own input path: xterm.input() throws text back here. */
  emitData(data: string) { for (const listener of [...this.dataListeners]) listener(data) }
  input(data: string) { this.emitData(data) }
}
vi.mock('@xterm/xterm', () => ({ Terminal: vi.fn(function (options: object) { return new FakeTerminal(options) }) }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { proposeDimensions() { return fake.dimensions } } }))

let measure: (() => void) | undefined
const disconnect = vi.fn()
let boxWidth = 800
let boxHeight = 600
beforeEach(() => {
  fake.terminals.length = 0
  fake.dimensions = { cols: 120, rows: 40 }
  boxWidth = 800
  boxHeight = 600
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => boxWidth)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => boxHeight)
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { measure = callback } observe() {} disconnect = disconnect })
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); disconnect.mockClear(); measure = undefined })

const info = { id: 'terminal' as WebTerminalId, title: 'bash', shell: { path: '/bin/bash', name: 'bash', args: ['-i'] }, cwd: '/workspace', cols: 80, rows: 24, state: 'running' as const, exitCode: null }
const environment = { cwd: '/workspace', maxCols: 200, maxRows: 100, scrollback: 1000, maxInputBytes: 1000 }
const idle: TerminalViewState = { phase: 'idle', writable: false, environment }
it('rejects a lazy terminal without its root theme before loading an emulator', () => {
  const { props: { useTheme, ...unbound }, view } = mount()
  view.unmount()
  expect(useTheme).toBeDefined()
  expect(() => render(<LazyTerminalBody {...unbound} />)).toThrow('The terminal requires the theme root hook')
})
const titleSurfaces = [
  {
    name: 'docked tab', selector: '[data-dockkit-tab]',
    wrap: (title: ReactNode) => <div role="tab" tabIndex={0} aria-selected data-dockkit-tab="tab"><span>{title}</span></div>,
  },
  {
    name: 'floating grip', selector: '[data-dockkit-float-grip]',
    wrap: (title: ReactNode) => <header data-dockkit-float-grip="pane"><div data-dockkit-float-title><span>{title}</span></div></header>,
  },
]
function mount(
  initial: TerminalViewState | undefined = idle,
  dictionary = en,
  active = true,
  extra: Pick<TerminalBodyProps, 'bindActions' | 'saveToDocuments'> = {},
) {
  let state: TerminalViewState | undefined = initial
  let visible = true
  let theme: ThemeSnapshot = {
    preference: 'light', fontSizes: { text: 14, code: 11, terminal: 13 }, fontFamilies: { text: '', code: '', terminal: '' },
    active: { id: 'light', colorScheme: 'light', tokens: {} }, themes: [], revision: 0,
  }
  const detach = vi.fn()
  const model = {
    mount: vi.fn(() => detach), refresh: vi.fn(async () => {}),
    rename: vi.fn(async () => {}), connect: vi.fn(), dismissInputNotice: vi.fn(), write: vi.fn(), resize: vi.fn(), acknowledge: vi.fn(),
  }
  const openTab = vi.fn()
  const unbindRename = vi.fn()
  const bindRename = vi.fn((_key: string, _edit: () => void) => unbindRename)
  const tab = () => ({ panel: { active }, tab: { id: 'tab', title: 'Terminal', visible, actions: { openTab } } })
  function useTerminal(key: string): TerminalViewState | undefined
  function useTerminal(key: string, select: (value: TerminalViewState | undefined) => string | undefined): string | undefined
  function useTerminal(_key: string, select?: (value: TerminalViewState | undefined) => string | undefined) {
    return select === undefined ? state : select(state)
  }
  const props = {
    view: () => model,
    useTerminal,
    useTheme: (select: (value: ThemeSnapshot) => ThemeSnapshot) => select(theme),
    useTabInfo: tab, bindRename, t: makeTranslate(dictionary),
    ...extra,
  } satisfies TerminalBodyProps & Parameters<typeof TerminalTitle>[0]
  const view = render(<TerminalBody {...props} />)
  return {
    view, props, model, detach, openTab, bindRename, unbindRename,
    changeTheme(next: Partial<ThemeSnapshot> = {}) {
      theme = { ...theme, ...next, revision: theme.revision + 1 }
      view.rerender(<TerminalBody {...props} />)
    },
    update(next: TerminalViewState | undefined, shown = visible) {
      state = next; visible = shown; view.rerender(<TerminalBody {...props} />)
    },
  }
}

it('mounts automatic startup and offers retry only when startup fails', () => {
  const h = mount({ ...idle, phase: 'loading', environment: undefined })
  expect(h.model.mount).toHaveBeenCalledOnce()
  expect(h.view.getByRole('status').textContent).toBe(en.loading)
  expect(h.view.queryByRole('combobox')).toBeNull()
  expect(h.view.queryByRole('button')).toBeNull()
  h.update({ ...idle, phase: 'failed', error: 'unavailable' })
  expect(h.view.getByRole('alert').textContent).toContain('unavailable')
  fireEvent.click(h.view.getByRole('button', { name: en.retry }))
  expect(h.model.refresh).toHaveBeenCalledOnce()
  h.update({ ...idle, phase: 'disconnected' })
  fireEvent.click(h.view.getByRole('button', { name: en.reconnect }))
  expect(h.model.refresh).toHaveBeenCalledTimes(2)
  h.update({ ...idle, phase: 'creating' })
  expect(h.view.getByRole('status').textContent).toBe(en.creating)
  h.update({ ...idle, phase: 'closing' })
  expect(h.view.queryByRole('status')).toBeNull()
  expect(h.view.queryByRole('button')).toBeNull()
  h.update(undefined)
  expect(h.view.container.childElementCount).toBe(0)
  expect(h.model.mount).toHaveBeenCalledOnce()
})

it('shows only the terminal screen while connected and detaches on unmount', () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  expect(h.view.getByRole('textbox', { name: en.title })).toBeDefined()
  expect(h.view.queryByRole('status')).toBeNull()
  expect(h.view.queryByRole('button')).toBeNull()
  expect(h.view.queryByRole('combobox')).toBeNull()
  expect(h.view.queryByRole('heading')).toBeNull()
  expect(h.view.queryByText('/workspace')).toBeNull()
  expect(h.view.container.querySelector('header')).toBeNull()
  h.view.unmount()
  expect(h.detach).toHaveBeenCalledOnce()
})

it('does not focus a second visible pane when it becomes writable', () => {
  const h = mount({ phase: 'connecting', writable: false, info }, en, false)
  h.update({ phase: 'connected', writable: true, info })
  expect(fake.terminals[0]!.focus).not.toHaveBeenCalled()
})

it('shows a dismissible delivery notice without echoing input or offering a resend', () => {
  const h = mount({ phase: 'connected', writable: true, info, inputUnconfirmed: true })
  expect(h.view.getByRole('status').textContent).toBe(en.inputUnconfirmed)
  fireEvent.click(h.view.getByRole('button', { name: en.dismissNotice }))
  expect(h.model.dismissInputNotice).toHaveBeenCalledOnce()
  expect(h.model.write).not.toHaveBeenCalled()
})

it('shows a title warning while the terminal stays writable', () => {
  const state: TerminalViewState = { phase: 'connected', writable: true, info }
  const h = mount({ ...state, renameFailed: true })
  expect(h.view.getByRole('alert').textContent).toBe(en.renameFailed)
  h.update(state)
  expect(h.view.queryByRole('alert')).toBeNull()
})

it('keeps one emulator across rename and locale updates, applies snapshots and output once, and releases listeners', () => {
  const snapshot: TerminalViewState = { ...idle, info, phase: 'connected', writable: true, render: { revision: 1, frame: { type: 'snapshot', sequence: 0, info, screen: 'restored' } } }
  const h = mount(snapshot)
  const terminal = fake.terminals[0]!
  expect(terminal.reset).toHaveBeenCalledOnce()
  expect(terminal.write).toHaveBeenCalledWith('restored', expect.any(Function))
  expect(h.model.acknowledge).toHaveBeenCalledWith(1)
  expect(terminal.focus).toHaveBeenCalledOnce()
  terminal.emitData('help\t')
  expect(h.model.write).toHaveBeenCalledWith('help\t')
  h.update({ ...snapshot, render: { revision: 2, frame: { type: 'output', sequence: 1, data: 'live' } } })
  expect(terminal.write).toHaveBeenCalledWith('live', expect.any(Function))
  h.update({ ...snapshot, render: { revision: 2, frame: { type: 'output', sequence: 1, data: 'duplicate' } } })
  expect(terminal.write).toHaveBeenCalledTimes(2)
  h.update({ ...snapshot, info: { ...info, title: 'Development' } })
  h.view.rerender(<TerminalBody {...h.props} t={makeTranslate(zh)} />)
  expect(fake.terminals).toHaveLength(1)
  expect(terminal.textarea?.getAttribute('aria-label')).toBe(zh.title)
  h.view.unmount()
  expect(terminal.dispose).toHaveBeenCalledOnce()
  expect(terminal.disposeInput).toHaveBeenCalledTimes(2)
  expect(disconnect).toHaveBeenCalledOnce()
})

it('acknowledges consecutive output after each xterm write when browser frames are suspended', () => {
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
  const snapshot: TerminalViewState = { ...idle, info, phase: 'connected', writable: true }
  const h = mount(snapshot)
  for (const revision of [1, 2, 3]) {
    h.update({ ...snapshot, render: { revision, frame: { type: 'output', sequence: revision, data: String(revision) } } })
    expect(h.model.acknowledge).toHaveBeenLastCalledWith(revision)
  }
})

it('displays disconnect, close and exit states and offers explicit reconnection and takeover', () => {
  const h = mount({ ...idle, info, phase: 'connecting' })
  expect(h.view.getByRole('status').textContent).toBe(en.connecting)
  h.update({ ...idle, info, phase: 'connected' })
  expect(h.view.getByRole('status').textContent).toContain(en.readonly)
  expect(fake.terminals[0]!.options.disableStdin).toBe(true)
  fireEvent.click(h.view.getByRole('button', { name: en.control }))
  expect(h.model.connect).toHaveBeenCalledOnce()
  for (const phase of ['disconnected', 'failed'] as const) {
    h.update({ ...idle, info, phase })
    fireEvent.click(h.view.getByRole('button', { name: en.reconnect }))
  }
  expect(h.model.connect).toHaveBeenCalledTimes(3)
  h.update({ ...idle, info, phase: 'closing' })
  expect(h.view.queryByRole('status')).toBeNull()
  h.update({ ...idle, info, phase: 'closed' })
  expect(h.view.getByRole('status').textContent).toContain(en.closed)
  h.update({ ...idle, info: { ...info, state: 'exited', exitCode: 5 }, phase: 'connected' })
  expect(h.view.getByRole('status').textContent).toContain('Process exited (5)')
  h.update({ ...idle, info: { ...info, state: 'exited', error: 'provider stopped' }, phase: 'connected' })
  expect(h.view.getByRole('status').textContent).toContain('Process exited (—)')
  expect(h.view.getByRole('alert').textContent).toContain('provider stopped')
  h.update({ ...idle, info: { ...info, state: 'failed', error: 'provider unreachable' }, phase: 'connected' })
  expect(h.view.getByRole('status').textContent).toBe(en.unavailable)
})

it('updates screen, cursor and selection colors without replacing the terminal or clearing output', () => {
  const colors = { backgroundColor: 'rgb(255, 255, 255)', color: 'rgb(23, 25, 29)' }
  vi.spyOn(window, 'getComputedStyle').mockImplementation(() => colors as CSSStyleDeclaration)
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  const terminal = fake.terminals[0]!
  expect(terminal.options.theme).toMatchObject({
    background: colors.backgroundColor, foreground: colors.color, cursor: colors.color, selectionForeground: colors.backgroundColor,
  })
  const appliedTheme = terminal.options.theme
  h.changeTheme()
  expect(terminal.options.theme).toBe(appliedTheme)
  colors.backgroundColor = 'rgb(23, 25, 29)'
  colors.color = 'rgb(231, 233, 238)'
  h.changeTheme()
  expect(terminal.options.theme).toEqual({
    background: colors.backgroundColor, foreground: colors.color, cursor: colors.color, cursorAccent: colors.backgroundColor,
    selectionBackground: colors.color, selectionForeground: colors.backgroundColor, selectionInactiveBackground: colors.color,
  })
  expect(fake.terminals).toEqual([terminal])
  expect(terminal.reset).not.toHaveBeenCalled()
  expect(terminal.dispose).not.toHaveBeenCalled()
  expect(h.model.mount).toHaveBeenCalledOnce()
  expect(h.detach).not.toHaveBeenCalled()
})

it('applies the terminal font list and size and refits without replacing the terminal', () => {
  const state: TerminalViewState = { ...idle, info, phase: 'connected', writable: true }
  const h = mount(state)
  const terminal = fake.terminals[0]!
  const stack = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
  expect(terminal.options.fontFamily).toBe(stack)
  h.model.resize.mockClear()
  h.changeTheme({ fontFamilies: { text: '"Inter"', code: '', terminal: '' } })
  expect(h.model.resize).not.toHaveBeenCalled()
  fake.dimensions = { cols: 100, rows: 30 }
  h.changeTheme({ fontFamilies: { text: '', code: '', terminal: '"MesloLGS NF"' } })
  expect(terminal.options.fontFamily).toBe(`"MesloLGS NF", ${stack}`)
  expect(h.model.resize).toHaveBeenCalledWith(100, 30)
  h.model.resize.mockClear()
  h.update(state, false)
  h.changeTheme({ fontFamilies: { text: '', code: '', terminal: '' } })
  expect(terminal.options.fontFamily).toBe(stack)
  expect(h.model.resize).not.toHaveBeenCalled()
  h.update(state, true)
  expect(terminal.options.fontSize).toBe(13)
  fake.dimensions = { cols: 90, rows: 25 }
  h.changeTheme({ fontSizes: { text: 14, code: 11, terminal: 16 } })
  expect(terminal.options.fontSize).toBe(16)
  expect(h.model.resize).toHaveBeenCalledWith(90, 25)
  expect(fake.terminals).toEqual([terminal])
  expect(terminal.dispose).not.toHaveBeenCalled()
})

it('reads the current theme on xterm render and releases the cursor listener on unmount', () => {
  const colors = { backgroundColor: 'rgb(255, 255, 255)', color: 'rgb(23, 25, 29)' }
  const cursor = document.createElement('span')
  cursor.className = 'xterm-cursor'
  cursor.style.backgroundColor = 'black'
  cursor.style.color = 'cyan'
  const readStyle = window.getComputedStyle.bind(window)
  vi.spyOn(window, 'getComputedStyle').mockImplementation(element => element === cursor ? readStyle(element) : colors as CSSStyleDeclaration)
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  const terminal = fake.terminals[0]!
  const screen = terminal.textarea!.parentElement!
  screen.append(cursor)
  const appliedTheme = terminal.options.theme
  terminal.renderFrame?.()
  expect(screen.style.getPropertyValue('--terminal-cursor')).toBe('#ffffff')
  expect(screen.style.getPropertyValue('--terminal-cursor-accent')).toBe('#000000')
  expect(terminal.options.theme).toBe(appliedTheme)

  colors.backgroundColor = 'rgb(23, 25, 29)'
  colors.color = 'rgb(231, 233, 238)'
  h.changeTheme()
  terminal.renderFrame?.()
  expect(screen.style.getPropertyValue('--terminal-cursor')).toBe(colors.color)
  expect(fake.terminals).toEqual([terminal])
  h.view.unmount()
  expect(terminal.disposeRender).toHaveBeenCalledOnce()
  expect(terminal.renderFrame).toBeUndefined()
})

it('fits only visible writable terminals with measurable dimensions and clamps the provider limits', () => {
  const frames: FrameRequestCallback[] = []
  const cancel = vi.fn()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback) - 1)
  vi.stubGlobal('cancelAnimationFrame', cancel)
  const frame = (): void => {
    measure?.()
    measure?.()
    expect(frames).toHaveLength(1)
    frames.shift()!(0)
  }
  const state: TerminalViewState = { ...idle, info, phase: 'connected', writable: true }
  const h = mount(state)
  const terminal = fake.terminals[0]!
  expect(h.model.resize).toHaveBeenCalledWith(120, 40)
  h.model.resize.mockClear()
  fake.dimensions = { cols: 500, rows: 300 }
  frame()
  expect(h.model.resize).toHaveBeenCalledWith(200, 100)
  h.model.resize.mockClear()
  h.update(state, false)
  frame()
  h.update({ ...state, writable: false }, true)
  frame()
  expect(h.model.resize).not.toHaveBeenCalled()
  expect(terminal.resize).toHaveBeenLastCalledWith(80, 24)
  boxWidth = 0
  h.update(state)
  frame()
  boxWidth = 800; boxHeight = 0
  frame()
  h.update({ ...state, info: { ...info, cols: 81 } })
  expect(h.model.resize).not.toHaveBeenCalled()
  boxHeight = 600
  fake.dimensions = undefined
  frame()
  h.update({ ...state, environment: undefined })
  fake.dimensions = { cols: 40, rows: 20 }
  frame()
  h.update(state)
  for (const dimensions of [{ cols: 1, rows: 20 }, { cols: 40, rows: 0 }]) { fake.dimensions = dimensions; frame() }
  expect(h.model.resize).not.toHaveBeenCalled()
  measure?.()
  h.view.unmount()
  expect(cancel).toHaveBeenCalledExactlyOnceWith(0)
})

it.each(titleSurfaces)('shows saved and attached terminal names in the $name', (surface) => {
  const h = mount(idle)
  const chip = () => surface.wrap(<TerminalTitle {...h.props} />)
  const title = render(chip())
  expect(title.container.textContent).toBe('Terminal')
  h.update({ ...idle, title: 'Saved terminal' })
  title.rerender(chip())
  expect(title.container.textContent).toBe('Saved terminal')
  h.update({ ...idle, info })
  title.rerender(chip())
  expect(title.container.textContent).toBe('bash')
  expect(title.container.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
  expect(title.container.querySelector('svg rect')).toBeNull()
})

it.each(titleSurfaces)('renames from the $name pointer target, preserving dragging and isolating editor shortcuts', (surface) => {
  const h = mount({ ...idle, title: 'Saved terminal' })
  const outer = vi.fn()
  const title = render(<div onPointerDown={outer} onClick={outer} onDoubleClick={outer} onKeyDown={outer}>
    {surface.wrap(<TerminalTitle {...h.props} />)}
  </div>)
  fireEvent.pointerDown(title.getByText('Saved terminal'))
  expect(outer).toHaveBeenCalledOnce()
  outer.mockClear()
  fireEvent.doubleClick(title.container.querySelector(surface.selector)!)
  const input = title.getByRole('textbox', { name: en.rename }) as HTMLInputElement
  expect(document.activeElement).toBe(input)
  expect(input.selectionStart).toBe(0)
  expect(input.selectionEnd).toBe('Saved terminal'.length)
  fireEvent.pointerDown(input)
  fireEvent.click(input)
  fireEvent.doubleClick(input)
  fireEvent.keyDown(input, { key: 'ArrowLeft' })
  fireEvent.change(input, { target: { value: ' Development ' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(h.model.rename).toHaveBeenCalledWith('Development')
  expect(h.model.rename).toHaveBeenCalledOnce()
  expect(title.queryByRole('textbox', { name: en.rename })).toBeNull()
  expect(outer).not.toHaveBeenCalled()
})

it.each(titleSurfaces)('handles Escape, unchanged names and IME composition while editing the $name', (surface) => {
  const h = mount({ ...idle, info })
  const title = render(surface.wrap(<TerminalTitle {...h.props} />))
  const edit = () => {
    fireEvent.doubleClick(title.container.querySelector(surface.selector)!)
    return title.getByRole('textbox', { name: en.rename })
  }
  let input = edit()
  fireEvent.change(input, { target: { value: 'Cancelled' } })
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(h.model.rename).not.toHaveBeenCalled()
  input = edit()
  fireEvent.blur(input)
  expect(h.model.rename).not.toHaveBeenCalled()
  input = edit()
  fireEvent.change(input, { target: { value: '   ' } })
  fireEvent.blur(input)
  expect(h.model.rename).not.toHaveBeenCalled()
  input = edit()
  fireEvent.change(input, { target: { value: '开发' } })
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
  expect(title.getByRole('textbox', { name: en.rename })).toBe(input)
  expect(h.model.rename).not.toHaveBeenCalled()
  fireEvent.blur(input)
  expect(h.model.rename).toHaveBeenCalledWith('开发')
})

it.each(titleSurfaces)('keeps a new $name when an unchanged editor loses focus', (surface) => {
  const h = mount({ ...idle, info })
  const title = render(surface.wrap(<TerminalTitle {...h.props} />))
  fireEvent.doubleClick(title.container.querySelector(surface.selector)!)
  const input = title.getByRole('textbox', { name: en.rename })
  h.update({ ...idle, info: { ...info, title: 'Updated' } })
  title.rerender(surface.wrap(<TerminalTitle {...h.props} />))
  fireEvent.blur(input)
  expect(h.model.rename).not.toHaveBeenCalled()
  expect(title.getByText('Updated')).toBeTruthy()
})

it.each(titleSurfaces)('removes the native $name listener when its title unmounts', (surface) => {
  const h = mount({ ...idle, info })
  const outer = vi.fn()
  const seat = (shown: boolean) => <div onDoubleClick={outer}>
    {surface.wrap(shown && <TerminalTitle {...h.props} />)}
  </div>
  const title = render(seat(false))
  const chip = title.container.querySelector(surface.selector)!
  const add = vi.spyOn(chip, 'addEventListener')
  const remove = vi.spyOn(chip, 'removeEventListener')
  title.rerender(seat(true))
  const listener = add.mock.calls.find(([type]) => type === 'dblclick')?.[1]
  expect(listener).toBeTypeOf('function')
  title.rerender(seat(false))
  expect(remove).toHaveBeenCalledWith('dblclick', listener)
  expect(remove).toHaveBeenCalledWith('keydown', add.mock.calls.find(([type]) => type === 'keydown')?.[1])
  expect(h.unbindRename).toHaveBeenCalledOnce()
  fireEvent.doubleClick(chip)
  expect(outer).toHaveBeenCalledOnce()
  expect(h.model.rename).not.toHaveBeenCalled()
})

it.each(titleSurfaces)('opens the $name editor from F2 and its registered menu action', (surface) => {
  const h = mount({ ...idle, info })
  const title = render(surface.wrap(<TerminalTitle {...h.props} />))
  const chip = title.container.querySelector(surface.selector)!
  fireEvent.keyDown(chip, { key: 'F2', altKey: true })
  expect(title.queryByRole('textbox', { name: en.rename })).toBeNull()
  fireEvent.keyDown(chip, { key: 'F2' })
  const input = title.getByRole('textbox', { name: en.rename })
  expect(document.activeElement).toBe(input)
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(h.model.rename).not.toHaveBeenCalled()
  const edit = h.bindRename.mock.calls[0]![1]
  act(edit)
  expect(document.activeElement).toBe(title.getByRole('textbox', { name: en.rename }))
  title.unmount()
  expect(h.unbindRename).toHaveBeenCalledOnce()
})

it('dismisses the tab menu before requesting terminal renaming and omits other kinds', () => {
  const h = mount(idle)
  const dismiss = vi.fn()
  const renameTitle = vi.fn(() => { expect(dismiss).toHaveBeenCalledOnce() })
  const props = { t: h.props.t, tab: { id: 'tab', kind: 'terminal' }, dismiss, renameTitle }
  const menu = render(<TerminalRenameItem {...props} />)
  const action = menu.getByRole('menuitem', { name: /Rename terminal/ })
  expect(action.getAttribute('aria-keyshortcuts')).toBe('F2')
  fireEvent.click(action)
  expect(renameTitle).toHaveBeenCalledExactlyOnceWith('tab')
  menu.rerender(<TerminalRenameItem {...props} tab={{ ...props.tab, kind: 'files' }} />)
  expect(menu.queryByRole('menuitem')).toBeNull()
})

it('starts a recovered screen with no local history when environment discovery is unavailable', () => {
  mount({ ...idle, info, environment: undefined })
  expect(fake.terminals[0]!.options).toHaveProperty('scrollback', 0)
})


it.each([en, zh])('translates known terminal failures while retaining unknown Host diagnostics', (dictionary) => {
  const h = mount(idle, dictionary)
  for (const issue of ['missingTerminal', 'inputFull', 'attachmentEnded', 'invalidOutput', 'terminalLimit', 'forbidden'] as const) {
    h.update({ ...idle, phase: 'failed', issue, error: 'raw diagnostic' })
    expect(h.view.getByRole('alert').textContent).toContain(dictionary[issue])
    expect(h.view.getByRole('alert').textContent).not.toContain('raw diagnostic')
  }
  h.update({ ...idle, phase: 'failed', error: 'Host permission denied' })
  expect(h.view.getByRole('alert').textContent).toContain('Host permission denied')
})

it.each([en, zh])('shows a localized permission denial without an unchanged-retry control', (dictionary) => {
  const h = mount({ ...idle, phase: 'failed', issue: 'forbidden', error: 'raw Host diagnostic' }, dictionary)
  expect(h.view.getByRole('alert').textContent).toContain(dictionary.forbidden)
  expect(h.view.getByRole('alert').textContent).not.toContain('raw Host diagnostic')
  expect(h.view.queryByRole('button')).toBeNull()
  h.update({ ...idle, phase: 'failed', error: 'offline' })
  expect(h.view.getByRole('button', { name: dictionary.retry })).toBeDefined()
})

it.each([en, zh])('offers explicit continuation for unconfirmed creation', (dictionary) => {
  const h = mount({ ...idle, phase: 'failed', issue: 'pendingCreation' }, dictionary)
  expect(h.view.getByRole('alert').textContent).toContain(dictionary.pendingCreation)
  expect(h.model.refresh).not.toHaveBeenCalled()
  fireEvent.click(h.view.getByRole('button', { name: dictionary.continueCreation }))
  expect(h.model.refresh).toHaveBeenCalledExactlyOnceWith(true)
  expect(h.openTab).not.toHaveBeenCalled()
})

it.each([en, zh])('offers an explicit new terminal for missing instances without retrying the lost process', (dictionary) => {
  const h = mount({ ...idle, phase: 'failed', issue: 'missingTerminal', error: 'raw Host diagnostic' }, dictionary)
  expect(h.view.getByRole('alert').textContent).toBe(dictionary.missingTerminal)
  expect(h.view.queryByRole('button', { name: dictionary.reconnect })).toBeNull()
  expect(h.view.queryByRole('button', { name: dictionary.retry })).toBeNull()
  expect(h.view.queryByRole('textbox')).toBeNull()
  fireEvent.click(h.view.getByRole('button', { name: dictionary.new }))
  expect(h.openTab).toHaveBeenCalledExactlyOnceWith('terminal', { replaceTab: true })
  expect(h.model.refresh).not.toHaveBeenCalled()
  expect(h.model.connect).not.toHaveBeenCalled()
})

it('removes a stale emulator when the Host confirms the terminal is missing', () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  const terminal = fake.terminals[0]!
  h.update({ ...idle, info, phase: 'failed', issue: 'missingTerminal' })
  expect(terminal.dispose).toHaveBeenCalledOnce()
  expect(h.view.queryByRole('textbox')).toBeNull()
  expect(h.view.getByRole('button', { name: en.new })).toBeDefined()
})

it('keeps the screen on a temporary disconnect and presents reconnection without transport diagnostics', () => {
  const h = mount({ ...idle, info, phase: 'disconnected', error: 'Remote mux WebSocket closed: 1006' })
  expect(h.view.queryByRole('alert')).toBeNull()
  expect(h.view.getByRole('status').textContent).toContain(en.disconnected)
  expect(h.view.getByRole('textbox')).toBeDefined()
  expect(h.view.queryByRole('button', { name: en.new })).toBeNull()
  fireEvent.click(h.view.getByRole('button', { name: en.reconnect }))
  expect(h.model.connect).toHaveBeenCalledOnce()
  expect(h.openTab).not.toHaveBeenCalled()
})

it('offers a new terminal after process exit while preserving its final output for reading', () => {
  const h = mount({ ...idle, info: { ...info, state: 'exited', exitCode: 0 }, phase: 'failed' })
  expect(h.view.getByRole('textbox')).toBeDefined()
  expect(h.view.queryByRole('button', { name: en.reconnect })).toBeNull()
  fireEvent.click(h.view.getByRole('button', { name: en.new }))
  expect(h.openTab).toHaveBeenCalledExactlyOnceWith('terminal', { replaceTab: true })
})

it('destroys the private emulator when permission or account invalidation clears its model', () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true, render: { revision: 1, frame: { type: 'snapshot', sequence: 0, info, screen: 'private output' } } })
  const terminal = fake.terminals[0]!
  expect(terminal.write).toHaveBeenCalledWith('private output', expect.any(Function))
  h.update({ phase: 'failed', writable: false, error: 'Terminal qualification revoked' })
  expect(terminal.dispose).toHaveBeenCalledOnce()
  expect(terminal.disposeInput).toHaveBeenCalledTimes(2)
  expect(h.view.queryByRole('textbox')).toBeNull()
  expect(h.view.getByRole('alert').textContent).toContain('Terminal qualification revoked')
})

it('keeps focus on another control when the active terminal becomes writable', () => {
  const button = document.body.appendChild(document.createElement('button'))
  try {
    const h = mount({ phase: 'connecting', writable: false, info })
    button.focus()
    h.update({ phase: 'connected', writable: true, info })
    expect(document.activeElement).toBe(button)
    expect(fake.terminals[0]!.focus).not.toHaveBeenCalled()
  } finally {
    button.remove()
  }
})

it('focuses the active terminal when the document has no focused element', () => {
  const h = mount({ phase: 'connecting', writable: false, info })
  const focus = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(null)
  try {
    h.update({ phase: 'connected', writable: true, info })
    expect(fake.terminals[0]!.focus).toHaveBeenCalledOnce()
  } finally {
    focus.mockRestore()
  }
})

function imeInsert(textarea: HTMLTextAreaElement, init: { data?: string | null; inputType?: string; isComposing?: boolean } = {}): void {
  textarea.dispatchEvent(new InputEvent('input', {
    data: init.data === undefined ? ' ' : init.data,
    inputType: init.inputType ?? 'insertText',
    isComposing: init.isComposing ?? false,
    bubbles: true,
    composed: true,
  }))
}
const flushTimers = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })

it('delivers IME text the emulator drops, as iOS Chinese input methods report the commit', async () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  const terminal = fake.terminals[0]!
  // xterm.js leaves this commit to its deferred helper-textarea diff: the keydown reports the
  // composition key, and the text only reaches the textarea afterwards.
  fireEvent.keyDown(terminal.textarea!, { key: ' ', code: 'Space', keyCode: 229 })
  imeInsert(terminal.textarea!)
  expect(h.model.write).not.toHaveBeenCalled()
  await flushTimers()
  expect(h.model.write).toHaveBeenCalledExactlyOnceWith(' ')
  h.view.unmount()
})

it('keeps a commit the emulator sends during the input event, without a preceding keydown', async () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  const terminal = fake.terminals[0]!
  // An emoji picker or a predictive-bar word commits this way: no keydown, and xterm sends it.
  terminal.synchronousInput = ' '
  imeInsert(terminal.textarea!)
  await flushTimers()
  expect(h.model.write).toHaveBeenCalledExactlyOnceWith(' ')
  h.view.unmount()
})

it('keeps the emulator delivery when its deferred diff wins the race', async () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  const terminal = fake.terminals[0]!
  fireEvent.keyDown(terminal.textarea!, { key: ' ', code: 'Space', keyCode: 229 })
  imeInsert(terminal.textarea!)
  terminal.emitData(' ')
  await flushTimers()
  expect(h.model.write).toHaveBeenCalledExactlyOnceWith(' ')
  h.view.unmount()
})

it('does not let unrelated deliveries hide a commit the emulator dropped', async () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  const terminal = fake.terminals[0]!
  fireEvent.keyDown(terminal.textarea!, { key: ' ', code: 'Space', keyCode: 229 })
  imeInsert(terminal.textarea!)
  // A terminal-protocol reply travels through the same data event while the commit is undecided.
  terminal.emitData('\x1b[I')
  await flushTimers()
  expect(h.model.write.mock.calls.filter(([data]) => data === ' ')).toEqual([[' ']])
  h.view.unmount()
})

it('delivers back-to-back commits that the emulator drops', async () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  const terminal = fake.terminals[0]!
  fireEvent.keyDown(terminal.textarea!, { key: ' ', code: 'Space', keyCode: 229 })
  imeInsert(terminal.textarea!, { data: ' ' })
  imeInsert(terminal.textarea!, { data: '，' })
  await flushTimers()
  expect(h.model.write.mock.calls).toEqual([[' '], ['，']])
  h.view.unmount()
})

it('never repeats a character the emulator already sent for the same keystroke', async () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  const terminal = fake.terminals[0]!
  // A physical keyboard sends the character on keypress and still inserts it into the textarea.
  fireEvent.keyDown(terminal.textarea!, { key: ' ', code: 'Space', keyCode: 32 })
  terminal.emitData(' ')
  imeInsert(terminal.textarea!, { data: ' ' })
  await flushTimers()
  expect(h.model.write).toHaveBeenCalledExactlyOnceWith(' ')
  h.view.unmount()
})

it('stops considering a commit once its keystroke ends', async () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  const terminal = fake.terminals[0]!
  fireEvent.keyDown(terminal.textarea!, { key: ' ', code: 'Space', keyCode: 229 })
  fireEvent.keyUp(terminal.textarea!, { key: ' ', code: 'Space', keyCode: 229 })
  // xterm delivers such an insertion itself once its own keystroke gate has cleared.
  imeInsert(terminal.textarea!, { data: ' ' })
  await flushTimers()
  expect(h.model.write).not.toHaveBeenCalled()
  h.view.unmount()
})

it('ignores an insertion that no composition key preceded', async () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  imeInsert(fake.terminals[0]!.textarea!, { data: 'a' })
  await flushTimers()
  expect(h.model.write).not.toHaveBeenCalled()
  h.view.unmount()
})

it('leaves composing, empty and non-text input events to the emulator', async () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  const terminal = fake.terminals[0]!
  imeInsert(terminal.textarea!, { data: 'n', isComposing: true })
  imeInsert(terminal.textarea!, { data: '你', inputType: 'insertCompositionText' })
  imeInsert(terminal.textarea!, { data: '' })
  imeInsert(terminal.textarea!, { data: null })
  imeInsert(terminal.textarea!, { data: '', inputType: 'deleteContentBackward' })
  await flushTimers()
  expect(h.model.write).not.toHaveBeenCalled()
  h.view.unmount()
})

it('drops a pending IME commit when the screen unmounts first', async () => {
  const h = mount({ ...idle, info, phase: 'connected', writable: true })
  imeInsert(fake.terminals[0]!.textarea!)
  h.view.unmount()
  await flushTimers()
  expect(h.model.write).not.toHaveBeenCalled()
})

it('binds copy, paste, exportScrollback, saveScrollback, and writable actions for the tab menu', async () => {
  const saveToDocuments = vi.fn()
  const unbind = vi.fn()
  let bound: Parameters<NonNullable<TerminalBodyProps['bindActions']>>[1] | undefined
  const bindActions = vi.fn<NonNullable<TerminalBodyProps['bindActions']>>((_id, actions) => {
    bound = actions
    return unbind
  })
  const h = mount({ ...idle, info, phase: 'connected', writable: true }, en, true, { bindActions, saveToDocuments })
  const terminal = fake.terminals[0]!
  expect(bound?.writable()).toBe(true)

  const writeText = vi.fn(async () => {})
  const readText = vi.fn(async () => 'pasted-cmd\n')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText, readText } })

  // Copy empty scrollback returns false
  expect(await bound?.copy()).toBe(false)
  // Copy prefers non-empty selection
  terminal.selectionText = 'selected-text'
  expect(await bound?.copy()).toBe(true)
  expect(writeText).toHaveBeenCalledWith('selected-text')
  // Copy falls back to scrollback when selection is empty or getSelection is unavailable
  terminal.selectionText = ''
  terminal.bufferLines = ['line-1', 'line-2']
  expect(await bound?.copy()).toBe(true)
  expect(writeText).toHaveBeenLastCalledWith('line-1\nline-2')
  terminal.getSelection = undefined
  expect(await bound?.copy()).toBe(true)

  // Paste writes to model when writable; ignores empty/rejected clipboard and read-only mode
  expect(await bound?.paste()).toBe(true)
  expect(h.model.write).toHaveBeenCalledWith('pasted-cmd\n')
  readText.mockRejectedValueOnce(new Error('denied'))
  expect(await bound?.paste()).toBe(false)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
  expect(await bound?.paste()).toBe(false)
  h.update({ ...idle, info: { ...info, title: '' }, phase: 'connected', writable: false })
  expect(bound?.writable()).toBe(false)
  expect(await bound?.paste()).toBe(false)

  // Export and save scrollback with fallback filename when title is blank
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:term-log')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  expect(bound).toBeDefined()
  bound?.exportScrollback()
  expect(createUrl).toHaveBeenCalledOnce()
  expect(click).toHaveBeenCalledOnce()
  bound?.saveScrollback?.()
  expect(saveToDocuments).toHaveBeenCalledWith('terminal.txt', 'line-1\nline-2')

  h.view.unmount()
  expect(unbind).toHaveBeenCalledOnce()
  vi.restoreAllMocks()
})
