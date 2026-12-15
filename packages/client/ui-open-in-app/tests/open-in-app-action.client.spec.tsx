// @vitest-environment jsdom
import { useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, act } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionListState } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { OpenInAppAction, type OpenInAppActionProps } from '../src/client/OpenInAppAction.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const SESSION = 'session' as SessionId
const t: OpenInAppActionProps['t'] = makeTranslate(zh)

interface Bench {
  props: OpenInAppActionProps
  launch: ReturnType<typeof vi.fn>
  choose: ReturnType<typeof vi.fn>
  choice: SnapshotStore<string>
}

function bench(over: {
  apps?: readonly string[] | null
  choice?: string
  cwd?: string
  launch?: (appId: string, path: string) => Promise<void>
  localTarget?: (sessionId: SessionId) => boolean
} = {}): Bench {
  const state: SessionListState = {
    ids: [SESSION],
    byId: over.cwd === undefined ? {} : {
      [SESSION]: { id: SESSION, displayTitle: 'session', running: false, blank: false, updatedAt: 0, cwd: over.cwd },
    },
    archivedById: {},
    current: SESSION,
    phase: 'ready',
    state: 'idle', error: null,
    subagentsByParent: {},
    jobsBySession: {}, observedJobs: {},
    currentAddress: undefined,
  }
  const apps = createSnapshotStore<readonly string[] | null>(over.apps ?? null)
  const choice = createSnapshotStore<string>(over.choice ?? '')
  const launch = vi.fn(over.launch ?? (async () => {}))
  const choose = vi.fn((appId: string) => { choice.set(appId) })
  function useSessions<T>(select: (snapshot: SessionListState) => T): T {
    return select(state)
  }
  // The production inject binds these sources through uSES; the bench does
  // the same so a published choice re-renders without a phase change.
  function useSelector<T, R>(source: { getSnapshot(): T; subscribe(fn: () => void): () => void }): (select: (value: T) => R) => R {
    return select => useSyncExternalStore(
      onChange => source.subscribe(onChange),
      () => select(source.getSnapshot()),
    )
  }
  const props: OpenInAppActionProps = {
    sessionId: SESSION,
    // Standard-kit feeds this contribution never reads; the slots contract
    // requires them and `as never` marks them intentionally unread.
    useSession: vi.fn() as never,
    useProjection: vi.fn() as never,
    usePanelInfo: vi.fn() as never,
    useRemoteAccess: () => true,
    useInput: vi.fn() as never,
    inputActions: vi.fn() as never,
    useSessions,
    useWorkspaces: vi.fn() as never,
    useOpenInAppApps: useSelector(apps),
    useOpenInAppChoice: useSelector(choice),
    retryLoad: vi.fn(),
    launch,
    choose,
    iconUrl: (appId: string) => `open-in-app/icon/${appId}`,
    localTarget: over.localTarget ?? (() => true),
    t,
  }
  return { props, launch, choose, choice }
}

describe('OpenInAppAction visibility', () => {
  it('offers a catalog retry for the local workspace without launching an app', () => {
    const { props, launch } = bench({ cwd: '/work' })
    const view = render(<OpenInAppAction {...props} useOpenInAppApps={select => select('failed')} />)
    fireEvent.click(screen.getByRole('button', { name: /重试/ }))
    expect(props.retryLoad).toHaveBeenCalledOnce()
    expect(launch).not.toHaveBeenCalled()
    view.rerender(<OpenInAppAction {...props} useOpenInAppApps={select => select('failed')} localTarget={() => false} />)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('renders nothing before availability arrives, with no apps, without a cwd, and for unnameable ids', () => {
    for (const over of [
      { apps: null, cwd: '/w' },
      { apps: [], cwd: '/w' },
      { apps: ['finder'] },
      { apps: ['finder'], cwd: '' },
      { apps: ['someday-an-app'], cwd: '/w' },
    ] as const) {
      const { container } = render(<OpenInAppAction {...bench(over).props} />)
      expect(container.innerHTML).toBe('')
      cleanup()
    }
  })

  it('renders nothing when the session belongs to a runtime other than the page host', () => {
    const { container } = render(<OpenInAppAction {...bench({
      apps: ['finder', 'cursor'], cwd: '/w', localTarget: () => false,
    }).props} />)
    expect(container.innerHTML).toBe('')
  })

  it('shows the remembered choice, falling back to the first available app when it is gone', () => {
    render(<OpenInAppAction {...bench({ apps: ['finder', 'cursor'], choice: 'cursor', cwd: '/w' }).props} />)
    expect(screen.getByRole('button', { name: zh['open.title'].replace('{app}', 'Cursor') })).toBeDefined()
    cleanup()

    render(<OpenInAppAction {...bench({ apps: ['finder', 'cursor'], choice: 'vscode', cwd: '/w' }).props} />)
    expect(screen.getByRole('button', { name: zh['open.title'].replace('{app}', zh['app.finder']) })).toBeDefined()
  })
})

describe('OpenInAppAction launching', () => {
  it('launches without painting the busy dress when the launch settles quickly', async () => {
    let resolve: () => void = () => {}
    const b = bench({
      apps: ['finder'],
      cwd: '/w/dir',
      launch: () => new Promise((r) => { resolve = r }),
    })
    render(<OpenInAppAction {...b.props} />)
    const main = screen.getByRole('button', { name: zh['open.title'].replace('{app}', zh['app.finder']) })
    fireEvent.click(main)
    expect(b.launch).toHaveBeenCalledWith('finder', '/w/dir')
    // No flash: the button keeps its idle dress while the launch is fast.
    expect((main as HTMLButtonElement).disabled).toBe(false)
    expect(main.getAttribute('data-state')).toBe('idle')
    // A second click while in flight is ignored rather than double-launching.
    fireEvent.click(main)
    expect(b.launch).toHaveBeenCalledTimes(1)

    resolve()
    await waitFor(() => {
      fireEvent.click(main)
      expect(b.launch).toHaveBeenCalledTimes(2)
    })
  })

  it('dresses a slow launch as busy, then shows the error state on failure', async () => {
    vi.useFakeTimers()
    let reject: (error: Error) => void = () => {}
    const b = bench({
      apps: ['finder'],
      cwd: '/w/dir',
      launch: () => new Promise((_, r) => { reject = r }),
    })
    render(<OpenInAppAction {...b.props} />)
    const main = screen.getByRole('button', { name: zh['open.title'].replace('{app}', zh['app.finder']) })
    fireEvent.click(main)

    // The busy dress appears only after the launch has taken a while.
    act(() => { vi.advanceTimersByTime(300) })
    expect((main as HTMLButtonElement).disabled).toBe(true)
    expect(main.getAttribute('data-state')).toBe('busy')

    act(() => { reject(new Error('launch failed')) })
    await act(async () => { await vi.runOnlyPendingTimersAsync() })
    expect(screen.getByRole('button', { name: zh['open.title'].replace('{app}', zh['app.finder']) })).toBeDefined()
  })

  it('shows the error state and decays back to idle after a fast failure', async () => {
    const b = bench({
      apps: ['finder'],
      cwd: '/w/dir',
      launch: () => Promise.reject(new Error('launch failed')),
    })
    render(<OpenInAppAction {...b.props} />)
    const main = screen.getByRole('button', { name: zh['open.title'].replace('{app}', zh['app.finder']) })
    fireEvent.click(main)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: zh['open.error'] })).toBeDefined()
    })
    // The error state decays back to idle.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: zh['open.title'].replace('{app}', zh['app.finder']) })).toBeDefined()
    }, { timeout: 4_000 })
  })

  it('names the application in the product tooltip on hover instead of a native title', async () => {
    render(<OpenInAppAction {...bench({ apps: ['finder'], cwd: '/w/dir' }).props} />)
    const main = screen.getByRole('button', { name: zh['open.title'].replace('{app}', zh['app.finder']) })
    expect(main.getAttribute('title')).toBeNull()
    fireEvent.mouseEnter(main)
    expect(await screen.findByText(zh['open.title'].replace('{app}', zh['app.finder']))).toBeDefined()
    fireEvent.mouseLeave(main)
    await waitFor(() => {
      expect(screen.queryByText(zh['open.title'].replace('{app}', zh['app.finder']))).toBeNull()
    })
  })

  it('opens the menu from the chevron, launches and persists a picked app', async () => {
    const b = bench({ apps: ['finder', 'cursor', 'terminal'], cwd: '/w/dir' })
    render(<OpenInAppAction {...b.props} />)
    fireEvent.click(screen.getByRole('button', { name: zh['menu.toggle'] }))
    const cursorItem = await screen.findByText('Cursor')
    fireEvent.click(cursorItem)
    expect(b.launch).toHaveBeenCalledWith('cursor', '/w/dir')
    // The pick persists once its launch has succeeded.
    await waitFor(() => {
      expect(b.choose).toHaveBeenCalledWith('cursor')
    })
  })

  it('keeps the remembered application when a picked application fails to launch', async () => {
    const b = bench({
      apps: ['finder', 'cursor'],
      choice: 'finder',
      cwd: '/w/dir',
      launch: appId => (appId === 'cursor' ? Promise.reject(new Error('launch failed')) : Promise.resolve()),
    })
    render(<OpenInAppAction {...b.props} />)
    fireEvent.click(screen.getByRole('button', { name: zh['menu.toggle'] }))
    fireEvent.click(await screen.findByText('Cursor'))
    expect(b.launch).toHaveBeenCalledWith('cursor', '/w/dir')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: zh['open.error'] })).toBeDefined()
    })
    // A failed pick never reaches the persisted choice…
    expect(b.choice.getSnapshot()).toBe('finder')
    // …so after the error dress decays the primary action still names and opens it.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: zh['open.title'].replace('{app}', zh['app.finder']) })).toBeDefined()
    }, { timeout: 4_000 })
    fireEvent.click(screen.getByRole('button', { name: zh['open.title'].replace('{app}', zh['app.finder']) }))
    expect(b.launch).toHaveBeenLastCalledWith('finder', '/w/dir')
  })

  it('remembers a picked application after its launch succeeds and the primary action follows it', async () => {
    const b = bench({ apps: ['finder', 'cursor'], choice: 'finder', cwd: '/w/dir' })
    render(<OpenInAppAction {...b.props} />)
    fireEvent.click(screen.getByRole('button', { name: zh['menu.toggle'] }))
    fireEvent.click(await screen.findByText('Cursor'))
    expect(b.launch).toHaveBeenCalledWith('cursor', '/w/dir')
    await waitFor(() => {
      expect(b.choice.getSnapshot()).toBe('cursor')
    })
    fireEvent.click(screen.getByRole('button', { name: zh['open.title'].replace('{app}', 'Cursor') }))
    expect(b.launch).toHaveBeenLastCalledWith('cursor', '/w/dir')
  })

  it('names the picked application in the hover tooltip', async () => {
    const b = bench({ apps: ['finder', 'cursor'], cwd: '/w/dir' })
    render(<OpenInAppAction {...b.props} />)
    fireEvent.click(screen.getByRole('button', { name: zh['menu.toggle'] }))
    fireEvent.click(await screen.findByText('Cursor'))
    const main = await screen.findByRole('button', { name: zh['open.title'].replace('{app}', 'Cursor') })
    fireEvent.mouseEnter(main)
    expect(await screen.findByText(zh['open.title'].replace('{app}', 'Cursor'))).toBeDefined()
  })

  it('ignores a menu pick while a launch is in flight', async () => {
    let resolve: () => void = () => {}
    const b = bench({
      apps: ['finder', 'cursor'],
      cwd: '/w/dir',
      launch: () => new Promise((r) => { resolve = r }),
    })
    render(<OpenInAppAction {...b.props} />)
    fireEvent.click(screen.getByRole('button', { name: zh['open.title'].replace('{app}', zh['app.finder']) }))
    expect(b.launch).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: zh['menu.toggle'] }))
    fireEvent.click(await screen.findByText('Cursor'))
    // Mid-flight the pick is ignored whole: no persisted choice, no launch.
    expect(b.choose).not.toHaveBeenCalled()
    expect(b.launch).toHaveBeenCalledTimes(1)
    resolve()
    await act(async () => {})
  })

  it('clears a pending error decay when a retry starts', async () => {
    vi.useFakeTimers()
    const outcomes: Array<() => Promise<void>> = [
      () => Promise.reject(new Error('launch failed')),
      // The retry stays in flight past the original decay deadline.
      () => new Promise(() => {}),
    ]
    const b = bench({
      apps: ['finder'],
      cwd: '/w/dir',
      launch: () => (outcomes.shift() ?? (() => Promise.resolve()))(),
    })
    render(<OpenInAppAction {...b.props} />)
    fireEvent.click(screen.getByRole('button', { name: zh['open.title'].replace('{app}', zh['app.finder']) }))
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: zh['open.error'] }))
    // Past the first failure's 2s decay: the stale timer must not flip the
    // in-flight retry's busy dress back to a clickable idle button.
    act(() => { vi.advanceTimersByTime(2_500) })
    const main = screen.getByRole('button', { name: zh['open.title'].replace('{app}', zh['app.finder']) })
    expect(main.getAttribute('data-state')).toBe('busy')
    expect((main as HTMLButtonElement).disabled).toBe(true)
  })

  it('closes an open menu on Escape without launching', async () => {
    const b = bench({ apps: ['finder', 'terminal'], cwd: '/w/dir' })
    render(<OpenInAppAction {...b.props} />)
    fireEvent.click(screen.getByRole('button', { name: zh['menu.toggle'] }))
    await screen.findByText(zh['app.terminal'])
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByText(zh['app.terminal'])).toBeNull()
    })
    expect(b.launch).not.toHaveBeenCalled()
  })

  it('falls back to the generic icon after a failed image load', async () => {
    const b = bench({ apps: ['terminal', 'cursor'], choice: 'terminal', cwd: '/w/dir' })
    const { container } = render(<OpenInAppAction {...b.props} />)
    const img = container.querySelector('img')
    expect(img?.getAttribute('src')).toBe('open-in-app/icon/terminal')
    if (img !== null) fireEvent.error(img)
    await waitFor(() => {
      expect(container.querySelector('img')).toBeNull()
      expect(container.querySelector('svg rect')).not.toBeNull()
    })
    act(() => { b.choice.set('cursor') })
    expect(container.querySelector('img')?.getAttribute('src')).toBe('open-in-app/icon/cursor')
    act(() => { b.choice.set('terminal') })
    expect(container.querySelector('img')).toBeNull()
  })
})
