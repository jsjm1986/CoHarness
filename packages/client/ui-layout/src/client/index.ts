/**
 * Layout plugin, browser half: one register() call contributes AppFrame into
 * the runtime's built-in 'root' slot and, in the same breath, declares the
 * four child slots (declaration = exclusive render authority), seats the
 * layout store (panel geometry), and wires the panel-action service face.
 * ctx.layout is the cross-plugin panel-action contract; navigation state lives
 * with the runtime sessions service. A second effect seats the theme
 * presenter, which projects ctx.theme snapshots onto document.body.
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { HostObservable, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import { AppFrame } from './AppFrame.tsx'
import { createLayoutStore } from './stores.ts'
import { en, zh, type LayoutKey } from './locales.ts'
import { en as shortcutEn, zh as shortcutZh } from './shortcut-locales.ts'
import { LayoutController, type PanelInfo } from './service.ts'
import { ThemePresenter } from './theme-presenter.ts'

// Contract exports only (export-convergence rule: cross-package consumers
// keep a symbol exported; test-only/package-internal symbols live off /src).
// ILayout: the ctx.layout face consumers and test fakes type against.
// OwnerShare contracts below are the render-side halves registrants compose
// against; the frame components and the store factory are package-internal.
export { LayoutController } from './service.ts'
export type { ILayout, MainPanelId, PanelInfo } from './service.ts'

/** Selector hook over root-scoped panel selection. */
export type UsePanelInfo = SnapshotSelectorHook<PanelInfo>

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The outward face only; the concrete service stays inside this plugin. */
    layout: import('./service.ts').ILayout
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Shell chrome copy (compact drawer toggle, overlay dismissal). */
    layout: LayoutKey
    /** Sidebar command labels. */
    'shortcuts.layout': keyof typeof shortcutZh
  }

  interface GlobalStandardProps {
    /** Subscribe to the selected main panel independently of parent renders. */
    usePanelInfo: UsePanelInfo
  }

  interface SlotMap {
    // The 'root' entry itself is the runtime's built-in slot (declared
    // there); these four are the frame's children, declared by the same
    // register() call that contributes AppFrame. Session owners never pass
    // sessionId: the framework injects it as a standard prop.
    /**
     * The whole left column. OCCUPIED by ui-sidebar's SidebarRoot, which
     * declares the workspace and settings seats inside it — registering here
     * replaces the navigation column outright rather than adding to it, and
     * the seats it declares disappear with it. To add something to the
     * sidebar, register into one of those inner seats instead.
     *
     * The occupant receives the frame's live column state (collapsed, width)
     * and is expected to render the compact control rail while collapsed.
     */
    'sidebar': { kind: 'single'; scope: 'root'; owner: SidebarOwnerProps }
    /**
     * The whole center column, keyed between the Conversation (reserved key
     * `conversation`, occupied by ui-conversation's ConversationRoot, which
     * declares the session body, composer, and input seats inside it) and
     * optional global panels — registering a `key` here adds a top-level
     * central surface selected through `ctx.layout.selectPanel`, and global
     * panels keep the current Session selection intact.
     *
     * Root scope keeps the viewport mounted across active-pane changes.
     * Occupants receive the shell's compact presentation flag; session facts
     * belong to their own scoped children — a global panel declares none of
     * the conversation's session seats.
     */
    'main': { kind: 'keyed'; scope: 'root'; owner: ConvOwnerProps }
    /**
     * The right details column, shown when the layout opens it. OCCUPIED by
     * ui-conversation's DetailsPanel, which declares the tool-details seat
     * inside it — registering here replaces the column and takes that seat
     * with it. Absent an occupant the column renders nothing.
     *
     * No owner props: the framework injects the session id and hooks for the
     * `session` scope, and `ctx.layout` owns whether the column is open.
     */
    'details': { kind: 'single'; scope: 'session'; owner: DetailsOwnerProps }
    /** Single auxiliary-panel root; owns its Session routing. */
    'rightbar': { kind: 'single'; scope: 'root'; owner: RightbarOwnerProps }
    /**
     * Full-width bottom content below all columns. Its rendered height
     * reduces the columns' available height; empty content reserves no space.
     * The occupant owns its height, visibility, and controls. It receives no
     * Session binding and remains mounted across main-panel navigation.
     */
    'shell.bottom': { kind: 'single'; scope: 'root' }
    /**
     * Frame-wide floating layer, above every column and outside their scroll
     * containers. Deliberately generic and unowned by any feature: a badge, a
     * toast stack or a status pill all belong here, and entries order among
     * themselves. The layer itself is click-through — entries opt back into
     * pointer events — so an occupant never blocks the app underneath.
     *
     * This is the additive seat for a frame-wide surface of your own: a fresh
     * `id` is added beside the shipped entries instead of replacing them.
     */
    'shell.overlay': { kind: 'list'; scope: 'root' }
    /** Tab-wide identity in the compact topbar or above the center beside a collapsed rail, available before Session selection. */
    'shell.mobile.header.context': { kind: 'list'; scope: 'root'; owner: { compact: boolean } }
    /** Localized compact title for a global main panel, keyed by its main-panel id. */
    'shell.mobile.header.title': { kind: 'keyed'; scope: 'root' }
    /** Session-scoped actions rendered in the compact AppFrame topbar. */
    'shell.mobile.header.actions': { kind: 'list'; scope: 'session'; owner: MobileHeaderActionOwnerProps }
  }
}

// OwnerShare contracts — the render-side share the slot owner supplies at
// renderSlot. Registrants IMPORT these and compose their full component props
// from the framework-derived shares. Conversation business state and actions arrive through
// framework-standard hooks and each registrant's inject face, not owner props.

/** Sidebar owner share: live column state from the frame's concession solve. */
export interface SidebarOwnerProps {
  /** True when the sidebar is closed (the column renders the compact control rail). */
  collapsed: boolean
  /** Rendered column width in px (SIDEBAR_COLLAPSED when collapsed). */
  width: number
}

/** Main-panel owner share: the shell's resolved compact mode. */
export interface ConvOwnerProps {
  /** True when the frame is using the phone presenter. */
  compact?: boolean
}

/** Exact Tool identity and visibility; Session scope arrives through the framework. */
export interface DetailsOwnerProps {
  /** Whether the tab is visible; hidden tabs suspend independent reads. */
  readEnabled?: boolean
  /** Exact call identity, independent of the active chat selection. */
  callId?: string
  /** Display fallback while the durable call is loading. */
  toolName?: string
  /** Close this tab through its owning layout. */
  close?: () => void
}

/** Frame geometry and explicit Session for the auxiliary-panel root. */
export interface RightbarOwnerProps {
  /** Available panel width in pixels. */
  width: number
  /** Current viewport width in pixels. */
  viewportWidth: number
  /** Whether normal presentation has room. */
  canShow: boolean
  /** Explicit pane target; omission follows current Session selection. */
  targetSessionId?: import('@deepseek-ai/dsh-client-runtime/client').SessionId
}

/** Mobile topbar action owner share: the slot is rendered only in compact mode. */
export interface MobileHeaderActionOwnerProps {}

/** Dictionary namespace owned by this plugin (shell chrome copy). */
const NS = 'layout'

/** Required services (cordis fiber inject — the loader passes all module exports as an object plugin). */
export const inject = ['slots', 'theme', 'locale', 'shortcuts', 'sessions']

/**
 * Client plugin body: provide ctx.layout, then one register() call — AppFrame
 * into 'root' with the four child-slot declarations, the layout store seat,
 * and the inject hook that hands the store's bound actions to the service.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-layout: dictionaries')
  ctx.effect(() => ctx.locale.register('shortcuts.layout', { zh: shortcutZh, en: shortcutEn }), 'ui-layout: command labels')
  const shortcutT = ctx.locale.bind('shortcuts.layout')

  ctx.effect(() => {
    // Exclusive store: one eagerly-created instance shared by the service and
    // the root entry, so ctx.layout reads live geometry before first render.
    const handle = createLayoutStore()
    const instance = handle.create()
    const store: typeof handle = { ...handle, create: () => instance }
    const viewportWidth: HostObservable<number> = {
      getSnapshot: () => instance.getSnapshot().viewportWidth,
      subscribe: listener => instance.subscribe(listener),
    }
    const panelInfo: HostObservable<PanelInfo> = {
      getSnapshot: () => instance.getSnapshot().panelInfo,
      subscribe: listener => instance.subscribe(listener),
    }
    const retainMainPanels = (): void => {
      instance.actions.retainMainPanels(ctx.slots.entries('main').flatMap(entry =>
        entry.options.key === undefined ? [] : [entry.options.key]))
    }
    const layout = new LayoutController(
      instance.actions, viewportWidth,
      id => ctx.slots.entries('main').some(entry => entry.options.key === id), panelInfo,
    )
    const disposePanelInfo = ctx.slots.provideRoot({ hooks: { panelInfo } })
    const disposeService = ctx.reflect.provide('layout', layout)
    const disposeShortcut = ctx.shortcuts.register({
      id: 'sidebar.left.toggle' as ShortcutCommandId, label: () => shortcutT('toggle'), aliases: ['sidebar', 'toggle left sidebar'],
      defaults: {
        'desktop:macos': { code: 'KeyB', modifiers: ['primary'] },
        'desktop:windows': { code: 'KeyB', modifiers: ['primary'] },
        'desktop:linux': { code: 'KeyB', modifiers: ['primary'] },
        'web:macos': { code: 'KeyB', modifiers: ['primary', 'alt'] },
        'web:windows': { code: 'KeyB', modifiers: ['primary', 'alt'] },
      },
      regions: ['page', 'editable'], modals: [],
      resolve: () => ({ status: 'handled', run: () => { layout.toggleSidebar() } }),
    })
    const disposeRegistration = ctx.slots.register({
      name: 'root',
      locale: NS,
      children: {
        'sidebar': { kind: 'single', scope: 'root' },
        'main': { kind: 'keyed', scope: 'root' },
        'rightbar': { kind: 'single', scope: 'root' },
        'shell.bottom': { kind: 'single', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'shell.mobile.header.context': { kind: 'list', scope: 'root' },
        'shell.mobile.header.title': { kind: 'keyed', scope: 'root' },
        'shell.mobile.header.actions': { kind: 'list', scope: 'session' },
      },
      store,
      inject: () => ({ dismissRightbar: () => { layout.closeDetails() } }),
    }, AppFrame)
    const disposePanels = ctx.slots.subscribe('main', retainMainPanels)
    retainMainPanels()
    // Session selection restores the Conversation and releases the departed
    // owner's auxiliary target; its retained tabs keep their resource addresses.
    const sessions = ctx.sessions
    let lastCurrent = sessions.list.getSnapshot().current
    const stopSessions = sessions.list.subscribe(() => {
      const current = sessions.list.getSnapshot().current
      if (current === lastCurrent) return
      if (lastCurrent !== undefined) instance.actions.releaseRightbar(lastCurrent)
      lastCurrent = current
      if (instance.getSnapshot().panelInfo.activePanelId !== null) layout.selectPanel(null)
    })
    return () => {
      disposeShortcut()
      stopSessions()
      layout.dispose()
      disposePanels()
      disposeRegistration()
      disposePanelInfo()
      // provide()'s disposer settles asynchronously; teardown is synchronous fire-and-forget.
      void disposeService()
    }
  }, 'ui-layout: service + root registration')

  // Theme presentation: pure DOM writes from resolved snapshots — initial
  // state through the getter once, then event-driven only; no React path.
  ctx.effect(() => {
    const presenter = new ThemePresenter()
    presenter.apply(ctx.theme.getTheme())
    const off = ctx.on('theme/change', (snapshot) => { presenter.apply(snapshot) })
    return () => {
      off()
      presenter.dispose()
    }
  }, 'ui-layout: theme presenter')

  // Visual-viewport height as a root CSS variable: every frame mode sizes to
  // it (AppFrame.module.css), so the composer stays above the on-screen
  // keyboard where the layout viewport does not shrink (iOS). The scale
  // factor folds pinch-zoom back out — the frame tracks the layout viewport,
  // not the zoomed visual window. Absent visualViewport (jsdom, node e2e
  // booting the client tree) the variable stays unset and the 100% fallback
  // applies.
  ctx.effect(() => {
    const viewport = window.visualViewport
    // jsdom implements no visualViewport despite lib.dom's null-only typing.
    // oxlint-disable-next-line typescript/no-unnecessary-condition
    if (viewport === null || viewport === undefined) return () => {}
    const root = document.documentElement
    const write = () => {
      root.style.setProperty('--dsw-viewport-height', `${Math.round(viewport.height * viewport.scale)}px`)
    }
    write()
    viewport.addEventListener('resize', write)
    return () => {
      viewport.removeEventListener('resize', write)
      root.style.removeProperty('--dsw-viewport-height')
    }
  }, 'ui-layout: visual viewport height variable')
}
