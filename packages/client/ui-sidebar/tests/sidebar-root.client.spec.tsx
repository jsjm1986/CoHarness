// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { holdInert } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ReactNode } from 'react'
import type {
  SidebarFooterActionOwnerProps, SidebarRootComponentProps, SidebarSectionOwnerProps,
  SidebarSettingsActionOwnerProps, SidebarSettingsOwnerProps,
} from '../src/client/contract/slots.ts'
import { SidebarRoot } from '../src/client/SidebarRoot.tsx'
import { en } from '../src/client/locales.ts'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'

// English-dictionary translate stub: the shell renders the same copy the
// assertions below query by accessible name.
const t: SidebarRootComponentProps['t'] = key => (en as Record<string, string>)[key] ?? (commonEn as Record<string, string>)[key] ?? key

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

// The shell never reads the global hooks itself, but they ride the standard
// props share; stub them as never-called functions.
const neverHook = (() => { throw new Error('shell must not read global hooks') }) as never
/** No global panels are registered in this bench: the panel list answers empty and PanelRow never mounts. */
const emptyPanels: SidebarRootComponentProps['usePanels'] = selector => selector([])

function mountShell({ collapsed = false, width = 300 }: { collapsed?: boolean; width?: number } = {}) {
  const startSession = vi.fn()
  const toggleSidebar = vi.fn()
  let regionOwner: SidebarSectionOwnerProps | undefined
  let settingsOwner: SidebarSettingsOwnerProps | undefined
  let settingsActionOwner: SidebarSettingsActionOwnerProps | undefined
  let footerActionOwner: SidebarFooterActionOwnerProps | undefined
  const brandMark = <span data-testid="custom-brand-mark">M</span>
  const brandName = <span data-testid="custom-brand-name">Custom Brand</span>
  let current = { collapsed, width }
  const root = () => (
    <SidebarRoot
      collapsed={current.collapsed} width={current.width}
      useSessions={neverHook} useWorkspaces={neverHook} useViewport={selector => selector({ mode: 'single', paneIds: [], paneRatios: [], collapsedIds: [] })}
      usePanels={emptyPanels} usePanelInfo={neverHook} selectPanel={vi.fn()}
      useRemoteAccess={() => true}
      startSession={startSession} toggleSidebar={toggleSidebar} t={t}
      renderSlot={((
        key: string,
        owner: SidebarFooterActionOwnerProps | SidebarSectionOwnerProps
          | SidebarSettingsActionOwnerProps | SidebarSettingsOwnerProps,
      ) => {
        if (key === 'sidebar.brand.mark') return brandMark
        if (key === 'sidebar.brand.name') return brandName
        if (key === 'sidebar.settings') {
          settingsOwner = owner
          return <div data-testid="settings-seat" data-wide={owner.wide} />
        }
        if (key === 'sidebar.settings.action') {
          settingsActionOwner = owner
          return <div data-testid="settings-action-seat" data-wide={owner.wide} />
        }
        if (key === 'sidebar.footer.action') {
          footerActionOwner = owner
          return <div data-testid="footer-action-seat" data-wide={owner.wide} />
        }
        regionOwner = owner as SidebarSectionOwnerProps
        return <div data-testid="region" data-wide={owner.wide} />
      }) as SidebarRootComponentProps['renderSlot']}
    />
  )
  const view = render(root())
  return {
    startSession,
    toggleSidebar,
    regionOwner: () => {
      if (regionOwner === undefined) throw new Error('region owner not rendered')
      return regionOwner
    },
    settingsOwner: () => {
      if (settingsOwner === undefined) throw new Error('settings owner not rendered')
      return settingsOwner
    },
    settingsActionOwner: () => {
      if (settingsActionOwner === undefined) throw new Error('settings action owner not rendered')
      return settingsActionOwner
    },
    footerActionOwner: () => {
      if (footerActionOwner === undefined) throw new Error('footer action owner not rendered')
      return footerActionOwner
    },
    rerender(next: Partial<typeof current>) {
      current = { ...current, ...next }
      view.rerender(root())
    },
  }
}

describe('SidebarRoot shell', () => {
  it('routes New Session (capsule + wordmark) and the column toggle', () => {
    const b = mountShell()
    expect(screen.getByTestId('custom-brand-mark')).toBeTruthy()
    expect(screen.getByTestId('custom-brand-name')).toBeTruthy()
    // Expanded, both the wordmark and the capsule start a session.
    const starters = screen.getAllByRole('button', { name: 'New session' })
    expect(starters).toHaveLength(2)
    for (const button of starters) fireEvent.click(button)
    expect(b.startSession).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    expect(b.toggleSidebar).toHaveBeenCalledOnce()
  })

  it('leaves the workbench instead of starting a session when in workbench mode', () => {
    const startSession = vi.fn()
    const exitWorkbench = vi.fn()
    render(<SidebarRoot
      collapsed={false} width={300}
      useSessions={neverHook} useWorkspaces={neverHook}
      useViewport={selector => selector({ mode: 'workbench', paneIds: [], paneRatios: [], collapsedIds: [] })}
      usePanels={emptyPanels} usePanelInfo={neverHook} selectPanel={vi.fn()}
      useRemoteAccess={() => true}
      exitWorkbench={exitWorkbench}
      startSession={startSession} toggleSidebar={vi.fn()} t={t}
      renderSlot={((_key: string, owner: SidebarSectionOwnerProps) =>
        <div data-testid="region" data-wide={owner.wide} />) as SidebarRootComponentProps['renderSlot']}
    />)
    expect(screen.queryByRole('button', { name: 'New session' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Exit workbench' }))
    expect(exitWorkbench).toHaveBeenCalledOnce()
    expect(startSession).not.toHaveBeenCalled()
  })

  it('routes New Session to start a session from a single viewport mode', () => {
    const startSession = vi.fn()
    render(<SidebarRoot
      collapsed={false} width={300}
      useSessions={neverHook} useWorkspaces={neverHook}
      useViewport={selector => selector({ mode: 'single', paneIds: [], paneRatios: [], collapsedIds: [] })}
      usePanels={emptyPanels} usePanelInfo={neverHook} selectPanel={vi.fn()}
      useRemoteAccess={() => true}
      startSession={startSession} toggleSidebar={vi.fn()} t={t}
      renderSlot={((_key: string, owner: SidebarSectionOwnerProps) =>
        <div data-testid="region" data-wide={owner.wide} />) as SidebarRootComponentProps['renderSlot']}
    />)
    const starters = screen.getAllByRole('button', { name: 'New session' })
    for (const button of starters) fireEvent.click(button)
    expect(startSession).toHaveBeenCalledTimes(starters.length)
  })

  it('renders generic brand fallbacks when no package fills the slots', () => {
    vi.stubEnv('DSH_CLIENT_COMMIT_HASH', '0123456')
    const { container } = render(<SidebarRoot
      collapsed={false} width={300}
      useSessions={neverHook} useWorkspaces={neverHook} useViewport={selector => selector({ mode: 'single', paneIds: [], paneRatios: [], collapsedIds: [] })}
      usePanels={emptyPanels} usePanelInfo={neverHook} selectPanel={vi.fn()}
      useRemoteAccess={() => true}
      startSession={vi.fn()} toggleSidebar={vi.fn()} t={t}
      renderSlot={((_key: string, _owner: unknown, options?: { fallback?: ReactNode }) =>
        options?.fallback ?? null) as SidebarRootComponentProps['renderSlot']}
    />)

    expect(screen.getByText('COHARNESS')).toBeTruthy()
    expect(screen.getByText('0123456')).toBeTruthy()
    expect(container.querySelector('svg[data-brand="coharness-mascot"]')).not.toBeNull()
  })

  it('hands the region its wide flag and clamps expandSidebar to the collapsed state', () => {
    const b = mountShell()
    expect(b.regionOwner().wide).toBe(true)
    // The settings seat rides the same wide flag (ui-settings renders the row).
    expect(b.settingsOwner().wide).toBe(true)
    expect(b.settingsActionOwner().wide).toBe(true)
    expect(b.footerActionOwner().wide).toBe(true)
    // Expanded: the request is a no-op (no accidental collapse).
    b.regionOwner().expandSidebar()
    expect(b.toggleSidebar).not.toHaveBeenCalled()
  })

  it('keeps the region mounted through collapse and expands on its request', () => {
    vi.useFakeTimers()
    const b = mountShell()
    b.rerender({ collapsed: true })
    // Wide content survives the crossfade window, then settles into the rail.
    expect(b.regionOwner().wide).toBe(true)
    vi.advanceTimersByTime(200)
    b.rerender({})
    expect(b.regionOwner().wide).toBe(false)
    expect(b.footerActionOwner().wide).toBe(false)
    expect(b.settingsActionOwner().wide).toBe(false)
    expect(screen.getByTestId('region')).toBeTruthy()
    b.regionOwner().expandSidebar()
    expect(b.toggleSidebar).toHaveBeenCalledOnce()
  })

  it('renders statically collapsed on a cold start (no crossfade classes)', () => {
    const b = mountShell({ collapsed: true })
    expect(b.regionOwner().wide).toBe(false)
    expect(screen.getByRole('button', { name: 'Open sidebar' })).toBeTruthy()
  })

  it('isolates fading controls and restores displaced focus to the settled rail', () => {
    vi.useFakeTimers()
    const b = mountShell()
    const brand = screen.getAllByRole('button', { name: 'New session' })[0]!
    const column = brand.closest<HTMLElement>('[data-sidebar-root]')!
    brand.focus()
    b.rerender({ collapsed: true })
    expect(column.inert).toBe(true)
    brand.blur()
    act(() => { vi.advanceTimersByTime(150) })
    expect(column.inert).toBe(false)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open sidebar' }))
  })

  it('releases an interrupted fade without replacing focus outside the sidebar', () => {
    vi.useFakeTimers()
    const b = mountShell()
    const toggle = screen.getByRole('button', { name: 'Collapse sidebar' })
    const column = toggle.closest<HTMLElement>('[data-sidebar-root]')!
    toggle.focus()
    b.rerender({ collapsed: true })
    const outside = document.createElement('button')
    document.body.append(outside)
    try {
      outside.focus()
      b.rerender({ collapsed: false, width: 240 })
      expect(column.inert).toBe(false)
      expect(document.activeElement).toBe(outside)
      act(() => { vi.advanceTimersByTime(150) })
      expect(b.regionOwner().wide).toBe(true)
    } finally { outside.remove() }
  })

  it('keeps another owner’s inert hold and releases its own on unmount', () => {
    vi.useFakeTimers()
    const b = mountShell()
    const column = screen.getByRole('button', { name: 'Collapse sidebar' }).closest<HTMLElement>('[data-sidebar-root]')!
    const release = holdInert(column)
    b.rerender({ collapsed: true })
    cleanup()
    expect(column.inert).toBe(true)
    release()
    expect(column.inert).toBe(false)
  })
})
