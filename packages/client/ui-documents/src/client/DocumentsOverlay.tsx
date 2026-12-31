/** Root document-picker host, independent of sidebar and pane lifetimes. */
import { useCallback, useEffect, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { DocumentsButtonInjected } from './DocumentsButton.tsx'
import { DocumentsModalView, useDocumentsModalLoad } from './DeferredDocumentsModal.tsx'
import { SaveToDocumentsDialog } from './SaveToDocumentsDialog.tsx'
import type { SaveToDocumentsState, SaveToDocumentsToast } from './save-store.ts'
import type { UserDocDirectoryIdType, UserDocRef, UserDocScope } from './documents-client.ts'
import { NS } from './locales.ts'

/** Action callbacks binding {@link SaveToDocumentsDialog} to {@link SaveToDocumentsStore}. */
export interface SaveToDocumentsActions {
  readonly close: () => void
  readonly setFileName: (value: string) => void
  readonly selectScope: (key: string) => void
  readonly selectFolder: (directoryId: UserDocDirectoryIdType) => void
  readonly setNewFolderOpen: (open: boolean) => void
  readonly setNewFolderName: (value: string) => void
  readonly createFolder: () => void
  readonly loadMoreScopes: () => void
  readonly retryFolders: () => void
  readonly submit: () => void
  readonly cancelSave: () => void
  readonly dismissToast: () => void
}

/** Injected face for the root overlay hosting both the document manager and the Save dialog. */
export interface DocumentsOverlayInjected extends DocumentsButtonInjected {
  hooks: DocumentsButtonInjected['hooks'] & {
    saveState?: HostObservable<SaveToDocumentsState>
    saveToast?: HostObservable<SaveToDocumentsToast | null>
  }
  share?: (url?: string, name?: string) => void
  saveActions?: SaveToDocumentsActions
}

type DocumentsOverlayProps = PropsRuntime<'shell.overlay'> & PropsLocale<typeof NS>
  & Omit<InjectFace<DocumentsOverlayInjected>, 'useSaveState' | 'useSaveToast'>
  & {
    useSaveState?: <S>(selector: (value: SaveToDocumentsState) => S) => S
    useSaveToast?: <S>(selector: (value: SaveToDocumentsToast | null) => S) => S
  }
  & PropsRenderFactories

function SaveToDocumentsOverlaySlot({
  useSaveState,
  useSaveToast,
  actions,
  t,
  onOpenDocuments,
}: {
  useSaveState: NonNullable<DocumentsOverlayProps['useSaveState']>
  useSaveToast: NonNullable<DocumentsOverlayProps['useSaveToast']>
  actions: SaveToDocumentsActions
  t: TranslateNS<'documents'>
  onOpenDocuments: () => void
}) {
  const state = useSaveState(snapshot => snapshot)
  const toast = useSaveToast(snapshot => snapshot)
  return (
    <SaveToDocumentsDialog
      state={state}
      toast={toast}
      t={t}
      onClose={actions.close}
      onFileNameChange={actions.setFileName}
      onSelectScope={actions.selectScope}
      onSelectFolder={actions.selectFolder}
      onToggleNewFolder={actions.setNewFolderOpen}
      onNewFolderNameChange={actions.setNewFolderName}
      onCreateFolder={actions.createFolder}
      onLoadMoreScopes={actions.loadMoreScopes}
      onRetryFolders={actions.retryFolders}
      onSubmit={actions.submit}
      onCancelSave={actions.cancelSave}
      onDismissToast={actions.dismissToast}
      onOpenDocuments={onOpenDocuments}
    />
  )
}

/**
 * Capture each picker request's destination independently of current selection.
 * @param props - root runtime hooks, locale, and document callbacks.
 * @returns the document manager while open, plus the global Save to My Documents dialog/toast.
 */
export function DocumentsOverlay({
  t, attachDocument, canAttachDocument, useSessions, useDeployment, privateResourceUrl, documentScopeFor,
  renderFactorySlot, useSaveState, useSaveToast, saveActions, share,
}: DocumentsOverlayProps) {
  const deployment = useDeployment(state => state)
  const currentSessionId = useSessions(snapshot => snapshot.current)
  const [open, setOpen] = useState(false)
  const [hasOpened, setHasOpened] = useState(false)
  const [mode, setMode] = useState<'manage' | 'select'>('manage')
  const [targetSessionId, setTargetSessionId] = useState<SessionId | undefined>()
  const [attachmentScope, setAttachmentScope] = useState<UserDocScope | undefined>()
  const loader = useDocumentsModalLoad()
  const { load } = loader
  const handleClose = useCallback(() => { setOpen(false) }, [])
  const openManager = useCallback(() => {
    load()
    setMode('manage')
    setTargetSessionId(currentSessionId)
    setAttachmentScope(currentSessionId === undefined ? undefined : documentScopeFor?.(currentSessionId))
    setHasOpened(true)
    setOpen(true)
  }, [currentSessionId, documentScopeFor, load])

  useEffect(() => {
    const openPicker = (event: Event): void => {
      load()
      const detail = event instanceof CustomEvent && typeof event.detail === 'object' && event.detail !== null
        ? event.detail as { mode?: unknown; sessionId?: unknown }
        : undefined
      setMode(detail?.mode === 'select' ? 'select' : 'manage')
      const target = typeof detail?.sessionId === 'string' ? detail.sessionId as SessionId : currentSessionId
      setTargetSessionId(target)
      setAttachmentScope(target === undefined ? undefined : documentScopeFor?.(target))
      setHasOpened(true)
      setOpen(true)
    }
    window.addEventListener('dsh-documents-open-picker', openPicker)
    return () => { window.removeEventListener('dsh-documents-open-picker', openPicker) }
  }, [currentSessionId, documentScopeFor, load])

  return (
    <>
      {hasOpened && (
        <DocumentsModalView
          loader={loader}
          renderFactorySlot={renderFactorySlot}
          open={open}
          showComputer={deployment.showComputer}
          allowDownloads={deployment.context?.allowDownloads !== false}
          permissionRefreshMs={deployment.context?.refreshAfterMs}
          allowedNodeId={deployment.aggregateComputers ? undefined : deployment.context?.entry.nodeId}
          onClose={handleClose}
          t={t}
          mode={mode}
          privateResourceUrl={privateResourceUrl}
          {...(share !== undefined && deployment.context && deployment.context.allowSharing !== false && !new URLSearchParams(typeof location === 'undefined' ? '' : location.search).has('dshShare')
            ? { onShare: share } : {})}
          attachmentScope={attachmentScope}
          attachmentTargetId={targetSessionId}
          {...(attachDocument === undefined || targetSessionId === undefined && mode !== 'select' ? {} : {
            canAttachDocument: () => targetSessionId !== undefined && (canAttachDocument?.(targetSessionId) ?? true),
            onAttachDocument: (document: UserDocRef) => targetSessionId !== undefined && attachDocument(document, targetSessionId),
          })}
        />
      )}
      {saveActions !== undefined && useSaveState !== undefined && useSaveToast !== undefined && (
        <SaveToDocumentsOverlaySlot
          useSaveState={useSaveState}
          useSaveToast={useSaveToast}
          actions={saveActions}
          t={t}
          onOpenDocuments={openManager}
        />
      )}
    </>
  )
}
