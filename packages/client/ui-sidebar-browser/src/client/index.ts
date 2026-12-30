/** Register the HTTP(S) Browser tab type in the right Sidebar. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { sessionPersistenceKey } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RpcId, ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { BrowserBody } from './view/BrowserBody.tsx'
import { BrowserTitle } from './view/BrowserTitle.tsx'
import { createBrowserControllers, type BrowserInjected, type BrowserInstructionDraft } from './browser/BrowserController.ts'
import { BROWSER_ID, browserDefinition } from './definition.tsx'
import { en, zh } from './locales.ts'
import { createScopedBrowserStore } from './browser/persistence.ts'

export type { BrowserBodyProps } from './view/BrowserBody.tsx'
export type { BrowserInjected } from './browser/BrowserController.ts'
export type { BrowserDocument, BrowserFrame, BrowserFrameState } from './browser/BrowserFrame.ts'
export type { BrowserFailure, BrowserHistoryEntry, BrowserNavigationStatus, BrowserTabState } from './browser/BrowserNavigation.ts'
export type { SidebarBrowserKey } from './locales.ts'
export type { BrowserState } from './browser/store.ts'
export type { BrowserAddressFailure, BrowserAddressResult, BrowserTarget } from './browser/url.ts'

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    /** Optional initial Browser URL. */
    browser: { readonly url?: string }
  }
}

/** Required Browser services. */
export const inject = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'layout', 'sessions', 'connection', 'projectUiPolicy']

/** Register the Browser type, localized guide entry, body, and title. */
export function apply(ctx: Context): void {
  ctx.on('web/browser-open', ({ sessionId, url }) => {
    ctx.sidebarRight.openSessionTab(sessionId, 'browser', { params: { url } })
    ctx.layout.focusRightbar(sessionId)
    return true
  })
  const namespace = 'sidebarBrowser'
  const t = ctx.locale.bind(namespace)
  const connection = ctx.get('connection') as ConnectionHandle
  const sessions = ctx.sessions
  const projectUiPolicy = ctx.projectUiPolicy
  const ownerKey = (sessionId: string) => sessionPersistenceKey(sessions, sessionId as SessionId,
    connection.hostDescription.getSnapshot()?.executionAuthorityRequired,
    projectUiPolicy.getSnapshot().verifiedAccountId)
  // Never put unsent instructions in browser history or local storage.
  let editor: { key: string; draft: BrowserInstructionDraft } | undefined
  const store = createScopedBrowserStore({
    key: ownerKey,
    subscribe(listener) {
      const stop = [
        sessions.list.subscribe(listener), projectUiPolicy.subscribe(listener), connection.hostDescription.subscribe(listener),
      ]
      return () => { for (const dispose of stop) dispose() }
    },
    origin: () => window.location.origin,
    onDispose: (dispose) => { ctx.effect(() => dispose, 'ui-sidebar-browser.persistence') },
  })
  ctx.effect(() => ctx.locale.register(namespace, { zh, en }), 'ui-sidebar-browser.copy')
  ctx.effect(() => ctx.sidebarRightTabs.register(browserDefinition(t)), 'ui-sidebar-browser.type')
  const openTabs = ctx.sidebarRight.openTabs
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: BROWSER_ID, locale: namespace, store,
    inject: (sessionId, actions) => ({
      ...createBrowserControllers(actions,
        // Committed layout membership, independent of mounted bodies and plugin lifetime.
        tabId => openTabs.getSnapshot().some(tab => tab.sessionId === sessionId && tab.tabId === tabId)),
      browserDraft: (tabId) => {
        const key = (view: string) => {
          const owner = ownerKey(sessionId)
          return owner && JSON.stringify([owner, tabId, view])
        }
        return {
          read: view => editor && editor.key === key(view) ? editor.draft : undefined,
          write: (view, draft) => {
            const id = key(view)
            if (id && draft) editor = { key: id, draft }
            else if (editor?.key === id) editor = undefined
          },
        }
      },
      sendBrowserTask: async (text: string, selection: string) => {
        const session = sessions.binding(sessionId)?.session
        if (!session || sessions.subagentAddress(sessionId)) return false
        const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
        const id = `browser-use.${selection}.${nonce}` as RpcId
        const result = await session.prompt([{ type: 'text', text }], 'queue', undefined, id)
        return result.ok
      },
    } satisfies BrowserInjected),
  }, BrowserBody)), 'ui-sidebar-browser.body')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title', key: BROWSER_ID, store,
  }, BrowserTitle)), 'ui-sidebar-browser.title')
}
