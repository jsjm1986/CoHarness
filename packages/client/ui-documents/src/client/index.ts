/**
 * `@deepseek-ai/dsh-client-ui-documents/client`
 *
 * Workspace document manager: browse, preview, upload, and delete documents
 * uploaded through the conversation input box.
 * @module client
 */

import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { DocumentsButton } from './DocumentsButton.tsx'
import type { DocumentsButtonInjected } from './DocumentsButton.tsx'
import { DocumentsOverlay, type DocumentsOverlayInjected, type SaveToDocumentsActions } from './DocumentsOverlay.tsx'
import { DeferredDocumentsModal, preloadDocumentsModal } from './DeferredDocumentsModal.tsx'
import { DocumentPreview } from './DocumentPreview.tsx'
import { SaveToDocumentsStore } from './save-store.ts'
import { NS, en, zh } from './locales.ts'
import type { DocumentsKey } from './locales.ts'

export type { DocumentsKey } from './locales.ts'
export type { DocumentsModalProps } from './DocumentsModal.tsx'
export type { DocumentPreviewProps } from './DocumentPreview.tsx'
export type { SaveToDocumentsState, SaveToDocumentsToast } from './save-store.ts'
export { formatBytes, getDateGroup } from './format.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    documents: DocumentsKey
  }
}

export const inject = ['slots', 'locale', 'sessions', 'conversation', 'connection', 'deploymentContext']

export function apply(ctx: ClientContext): void {
  const connection = ctx.get('connection') as ConnectionHandle
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-documents: dictionaries')
  const t = ctx.locale.bind(NS)
  const saveStore = new SaveToDocumentsStore({
    connection,
    getDeployment: () => ctx.deploymentContext.getSnapshot(),
    labels: {
      personalScope: () => t('save.scope.personal'),
      projectPending: id => t('scope.projectPending', { id: String(id) }),
      rootFolder: () => t('breadcrumb.root'),
    },
    onSaved: () => {
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('dsh-documents-changed'))
    },
  })
  ctx.effect(() => ctx.provide('userDocSave', saveStore), 'ui-documents: userDocSave service')
  ctx.effect(() => () => { saveStore.dispose() }, 'ui-documents: userDocSave cleanup')
  const ready = ctx.conversation.firstEditableComposer
  if (ready !== undefined) {
    ctx.effect(() => {
      let started = false
      const warmWhenReady = (): void => {
        if (started || !ready.getSnapshot()) return
        started = true
        preloadDocumentsModal()
      }
      const unsubscribe = ready.subscribe(warmWhenReady)
      warmWhenReady()
      return unsubscribe
    }, 'ui-documents: prepare picker after composer paint')
  }

  const injected = (): DocumentsButtonInjected => ({
    hooks: { deployment: ctx.deploymentContext },
    documentScopeFor: sessionId => ctx.sessions.runtimeIdentityFor?.(sessionId),
    privateResourceUrl: url => connection.privateResourceUrl?.(url) ?? url,
    canAttachDocument: sessionId => ctx.get('conversation')?.canAttachDocument(sessionId) ?? false,
    attachDocument: (document, targetSessionId) => {
      const sessionId = targetSessionId ?? ctx.sessions.list.getSnapshot().current
      if (sessionId === undefined) return false
      return ctx.get('conversation')?.attachDocument(sessionId, document) ?? false
    },
  })

  const saveActions: SaveToDocumentsActions = {
    close: () => { saveStore.close() },
    setFileName: (value) => { saveStore.setFileName(value) },
    selectScope: (key) => { saveStore.selectScope(key) },
    selectFolder: (directoryId) => { saveStore.selectFolder(directoryId) },
    setNewFolderOpen: (open) => { saveStore.setNewFolderOpen(open) },
    setNewFolderName: (value) => { saveStore.setNewFolderName(value) },
    createFolder: () => { void saveStore.createFolder() },
    loadMoreScopes: () => { saveStore.loadMoreScopes() },
    retryFolders: () => { saveStore.retryFolders() },
    submit: () => { void saveStore.submit() },
    cancelSave: () => { saveStore.cancelSave() },
    dismissToast: () => { saveStore.dismissToast() },
  }

  const overlayInjected = (): DocumentsOverlayInjected => ({
    ...injected(),
    hooks: {
      deployment: ctx.deploymentContext,
      saveState: saveStore.state,
      saveToast: saveStore.toast,
    },
    saveActions,
  })

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'documents.picker',
    locale: NS,
    inject: overlayInjected,
  }, DocumentsOverlay))

  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'documents',
    order: -10,
    locale: NS,
    inject: injected,
  }, DocumentsButton))
}

export { DocumentsButton, DeferredDocumentsModal as DocumentsModal, DocumentPreview }
