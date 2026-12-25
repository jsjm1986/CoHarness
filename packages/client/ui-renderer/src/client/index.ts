/**
 * Browser UI renderer. It installs the slot renderer after its Cordis
 * dependencies activate and exposes the mount operation used by the web boot
 * kernel after the required client entries activate.
 */
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { createElement, useLayoutEffect, useState, type FC, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, hydrateRoot, type Root } from 'react-dom/client'
import type { Context } from '@deepseek-ai/cordis'
import type { HostObservable, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import { createSlotRenderer } from './scoped-slots.tsx'
import { createDocumentPortal, type DocumentPortalProps } from './document-portal.tsx'
import { bindDocumentViewport, type DocumentViewport } from './document-viewport.ts'
import { buildRenderApp } from './app.tsx'

/** Selector hook over a session's conversation snapshot. */
export type UseSession<Snap extends object = object> = SnapshotSelectorHook<Snap>

export type {
  ChainRenderOpts, HostObservable, RenderOpts, SessionProvideInfo, SnapshotSelectorHook,
  SlotRenderer, SlotRendererHost, StoreInstanceLike,
} from '@deepseek-ai/dsh-client-ui-slots'
export type { SessionProviderProps } from './session-provider.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface GlobalStandardProps {
    /** Subscribe to a media query when the browser renderer is active. */
    useMediaQuery?: (query: string) => boolean
    /** Detect mobile input behavior independently of viewport width. */
    useMobile?: () => boolean
    /** Portals render in the Web document and release their native handlers on unmount. */
    useDocumentPortal?: () => FC<DocumentPortalProps>
    /** Read the current layout viewport in CSS pixels and follow window resizes. */
    useDocumentViewport?: () => DocumentViewport
  }
}

/** Mount operation exposed to the framework-free boot kernel. */
export interface UiRendererService {
  /**
   * Mount the assembled application into the supplied element.
   * @param container - Application mount point.
   * @returns Disposer that unmounts the React root.
   */
  mount: (container: HTMLElement) => () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Mount face provided after the UI renderer activates. */
    uiRenderer: UiRendererService
  }
}

/** Services required before application assembly. */
export const inject = ['slots', 'sessions', 'connection']

interface BootSnapshot {
  className: string
  html: string
}

/** Hydrate the kernel-owned loading DOM before replacing it with the application. */
function BootHandoff(props: { app: () => ReactNode; boot: BootSnapshot }): ReactNode {
  const [ready, setReady] = useState(false)
  useLayoutEffect(() => { setReady(true) }, [])
  if (ready) return props.app()
  return createElement('div', {
    className: props.boot.className,
    'data-dsh-boot': '',
    dangerouslySetInnerHTML: { __html: props.boot.html },
  })
}

/** Mount React while preserving the framework-free boot DOM through hydration. */
function mountApp(container: HTMLElement, app: () => ReactNode): Root {
  const boot = container.querySelector<HTMLElement>(':scope > [data-dsh-boot]')
  if (boot !== null) {
    return hydrateRoot(container, createElement(BootHandoff, {
      app,
      boot: { className: boot.className, html: boot.innerHTML },
    }))
  }
  const root = createRoot(container)
  flushSync(() => { root.render(app()) })
  return root
}

/**
 * Install the slot renderer and provide the application mount face.
 * @param ctx - Plugin context.
 */
export function apply(ctx: Context): void {
  ctx.slots.install(createSlotRenderer())
  const portal = createDocumentPortal(document)
  const media = new Map<string, HostObservable<boolean>>()
  const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  ctx.slots.provideRoot({
    keyedHooks: {
      mediaQuery(query) {
        const existing = media.get(query)
        if (existing !== undefined) return existing
        // Non-browser runs (node e2e booting the client tree) have no matchMedia.
        const list = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query) : undefined
        const source: HostObservable<boolean> = list === undefined ? {
          getSnapshot: () => false,
          subscribe: () => () => {},
        } : {
          getSnapshot: () => list.matches,
          subscribe(listener) {
            list.addEventListener('change', listener)
            return () => { list.removeEventListener('change', listener) }
          },
        }
        media.set(query, source)
        return source
      },
    },
    props: {
      useMobile: () => mobile,
      useDocumentPortal: () => portal,
      useDocumentViewport: bindDocumentViewport(document),
    },
  })
  const mounted = new Set<() => void>()
  const connection = ctx.get('connection') as ConnectionHandle
  const withdraw = (): void => {
    const failures: unknown[] = []
    for (const unmount of [...mounted]) {
      try { unmount() } catch (error) { failures.push(error) }
    }
    if (failures.length > 0) {
      // The whole document is being replaced; detached portals must not retain private account content.
      document.body.replaceChildren()
      throw new AggregateError(failures, 'Client account renderer cleanup failed')
    }
  }
  const onPrincipalChange = connection.onPrincipalChange
  if (onPrincipalChange !== undefined) {
    ctx.effect(() => onPrincipalChange(withdraw), 'ui-renderer: authenticated document withdrawal')
  }
  ctx.reflect.provide('uiRenderer', {
    mount: (container: HTMLElement): (() => void) => {
      const root = mountApp(container, buildRenderApp({ ctx }))
      let active = true
      const unmount = (): void => {
        if (!active) return
        active = false
        mounted.delete(unmount)
        try { root.unmount() } finally { container.replaceChildren() }
      }
      mounted.add(unmount)
      return unmount
    },
  })
}
