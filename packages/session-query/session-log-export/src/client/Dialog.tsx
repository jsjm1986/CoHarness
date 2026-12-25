import type { ObservableSnapshot, SaveToDocumentsSource, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionLogDownloadState } from './controller.ts'
import { NS } from './locales.ts'

/** Browser operations and state injected into the Session Header contribution. */
export interface SessionLogDownloadDialogInjected {
  hooks: {
    sessionLogDownload: ObservableSnapshot<SessionLogDownloadState>
    canSaveToDocuments?: ObservableSnapshot<boolean>
  }
  request: (sessionId: SessionId) => Promise<void>
  dismiss: (sessionId: SessionId) => void
  downloadMarkdown?: (sessionId: SessionId) => void
  saveMarkdownToDocuments?: (sessionId: SessionId) => void
  saveZipToDocuments?: (sessionId: SessionId) => Promise<void>
  saveToDocuments?: (source: SaveToDocumentsSource) => void
}

export type SessionLogDownloadDialogProps =
  PropsRuntime<'conversation.session.header.utilities'>
  & PropsLocale<typeof NS>
  & Omit<InjectFace<SessionLogDownloadDialogInjected>, 'useCanSaveToDocuments'>
  & { useCanSaveToDocuments?: <S>(selector: (value: boolean) => S) => S }

/**
 * Modal shared by the Session Header button and this browser's `/export` command.
 * @param props - Session runtime, bound controller state, actions, and localized copy.
 * @returns the modal portal contribution.
 */
export function SessionLogDownloadDialog({
  sessionId, useSessionLogDownload, useCanSaveToDocuments, dismiss, downloadMarkdown, saveMarkdownToDocuments, t,
}: SessionLogDownloadDialogProps) {
  const entry = useSessionLogDownload(state => state.bySession[String(sessionId)])
  const canSave = useCanSaveToDocuments?.(value => value) ?? (saveMarkdownToDocuments !== undefined)

  const status = entry?.status
  const open = entry?.open === true
  const error = status === 'error' ? entry?.error || t('dialog.commandFailed') : null
  const title = status === 'downloading'
    ? t('dialog.preparingTitle')
    : status === 'success' ? t('dialog.successTitle') : t('dialog.errorTitle')
  const description = status === 'downloading'
    ? t('dialog.preparingDescription')
    : status === 'success' ? t('dialog.successDescription') : error ?? t('dialog.commandFailed')

  return (
    <Modal
      open={open}
      onClose={() => { dismiss(sessionId) }}
      title={title}
      description={description}
      closeLabel={t('dialog.close')}
      footer={(
        <>
          {status === 'error' && downloadMarkdown !== undefined && (
            <Button variant="outline" onClick={() => { dismiss(sessionId); downloadMarkdown(sessionId) }}>
              {t('dialog.exportMarkdown')}
            </Button>
          )}
          {status === 'error' && canSave && saveMarkdownToDocuments !== undefined && (
            <Button variant="outline" onClick={() => { dismiss(sessionId); saveMarkdownToDocuments(sessionId) }}>
              {t('dialog.saveMarkdown')}
            </Button>
          )}
          <Button variant="primary" onClick={() => { dismiss(sessionId) }}>{t('dialog.close')}</Button>
        </>
      )}
    />
  )
}
