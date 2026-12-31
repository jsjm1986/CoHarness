/**
 * `@deepseek-ai/dsh-client-ui-documents/client`
 *
 * Workspace document manager: browse, preview, upload, and delete documents
 * uploaded through the conversation input box.
 * @module client
 */

import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { createSnapshotStore, workspaceFileDownloadUrl, type ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { DocumentsButton } from './DocumentsButton.tsx'
import type { DocumentsButtonInjected } from './DocumentsButton.tsx'
import { DocumentsOverlay, type DocumentsOverlayInjected, type SaveToDocumentsActions } from './DocumentsOverlay.tsx'
import { DeferredDocumentsModal, preloadDocumentsModal } from './DeferredDocumentsModal.tsx'
import { DocumentPreview } from './DocumentPreview.tsx'
import { ArtifactShareOverlay, type ArtifactRequest, type ArtifactInjected } from './ArtifactShareDialog.tsx'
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
      sourceUnavailable: () => t('save.sourceUnavailable'),
    },
    onSaved: () => {
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('dsh-documents-changed'))
    },
  })
  ctx.effect(() => ctx.provide('userDocSave', saveStore), 'ui-documents: userDocSave service')
  ctx.effect(() => () => { saveStore.dispose() }, 'ui-documents: userDocSave cleanup')
  const publication = createSnapshotStore<ArtifactRequest | null>(null)
  const available = (): boolean => ctx.deploymentContext.getSnapshot().context !== undefined
    && ctx.deploymentContext.getSnapshot().context?.allowSharing !== false
    && !new URLSearchParams(typeof location === 'undefined' ? '' : location.search).has('dshShare')
  const share = (url?: string, name?: string): void => {
    if (!available()) return
    if (url === undefined) { publication.set({}); return }
    const query = new URL(url, location.href).searchParams
    if (query.has('dshShare')) return
    const scope = query.get('scope') ?? query.get('dshTarget')
    const docId = query.get('id')
    const path = query.get('path') ?? ''
    publication.set({
      name: name ?? path.split('/').pop() ?? path,
      source: {
        scope, runtimeId: query.get('dshRuntime') ?? undefined, nodeId: query.get('dshNode') ?? undefined,
        file: docId === null ? { sessionId: query.get('sessionId'), path } : { docId },
      },
    })
  }
  ctx.effect(() => ctx.provide('artifactShare', {
    available,
    open: (file) => { share(workspaceFileDownloadUrl(connection, file.sessionId, file.path, file.runtimeTarget)) },
  }), 'ui-documents: artifact sharing')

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
    share,
  })

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'documents.picker',
    locale: NS,
    inject: overlayInjected,
  }, DocumentsOverlay))

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'documents.publication', locale: NS,
    inject: (): ArtifactInjected => ({
      hooks: { publication },
      dismiss: () => { publication.set(null) },
      privateUrl: path => connection.privateResourceUrl?.(path) ?? path,
    }),
  }, ArtifactShareOverlay))

  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'documents',
    order: -10,
    locale: NS,
    inject: injected,
  }, DocumentsButton))
}

export { DocumentsButton, DeferredDocumentsModal as DocumentsModal, DocumentPreview }
