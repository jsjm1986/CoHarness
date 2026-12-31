/**
 * Global destination-picker modal and shell-overlay Toast for `ctx.userDocSave`.
 * Pure presentational component: all state and I/O live in {@link SaveToDocumentsStore}.
 */

import { useId, type ReactNode } from 'react'
import {
  Button,
  IconCheckOutline16,
  IconPlusOutline16,
  Input,
  Modal,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { DocumentDestinationPicker } from './DocumentDestinationPicker.tsx'
import type { UserDocDirectoryIdType } from './documents-client.ts'
import type { SaveToDocumentsState, SaveToDocumentsToast } from './save-store.ts'
import css from './SaveToDocumentsDialog.module.css'

/** Controlled props passed by {@link DocumentsOverlay}. */
export interface SaveToDocumentsDialogProps {
  readonly state: SaveToDocumentsState
  readonly toast: SaveToDocumentsToast | null
  readonly t: TranslateNS<'documents'>
  readonly onClose: () => void
  readonly onFileNameChange: (value: string) => void
  readonly onSelectScope: (key: string) => void
  readonly onSelectFolder: (directoryId: UserDocDirectoryIdType) => void
  readonly onToggleNewFolder: (open: boolean) => void
  readonly onNewFolderNameChange: (value: string) => void
  readonly onCreateFolder: () => void
  readonly onLoadMoreScopes: () => void
  readonly onRetryFolders: () => void
  readonly onSubmit: () => void
  readonly onCancelSave: () => void
  readonly onDismissToast: () => void
  readonly onOpenDocuments: () => void
}

const SAVE_TOAST_HOLD_MS = 6000

/**
 * Render the Save to My Documents modal (when open) and the app-wide completion toast.
 * @param props - controlled store snapshots, callbacks, and localized copy.
 * @returns modal and/or toast elements mounted in `shell.overlay`.
 */
export function SaveToDocumentsDialog({
  state,
  toast,
  t,
  onClose,
  onFileNameChange,
  onSelectScope,
  onSelectFolder,
  onToggleNewFolder,
  onNewFolderNameChange,
  onCreateFolder,
  onLoadMoreScopes,
  onRetryFolders,
  onSubmit,
  onCancelSave,
  onDismissToast,
  onOpenDocuments,
}: SaveToDocumentsDialogProps): ReactNode {
  const fileNameId = useId()
  const hasScopes = state.scopes.length > 0
  const busy = state.saving || state.creatingFolder
  const canSubmit = !state.saving
    && !state.creatingFolder
    && !state.loadingScopes
    && !state.loadingFolders
    && !state.noWritableScope
    && (!state.scopePageFailed || hasScopes)
    && state.fileName.trim().length > 0

  const progressText = state.progress === null
    ? ''
    : state.progress.stage === 'reading-source'
      ? t('save.readingSource')
      : state.progress.stage === 'verifying'
        ? t('save.verifying')
        : t('save.progress', { percent: String(state.progress.percent) })

  return (
    <>
      <Modal
        open={state.open}
        onClose={state.saving ? onCancelSave : onClose}
        title={t('save.title')}
        closeLabel={t('modal.close')}
        className={(hasScopes ? css.dialogWide : css.dialogCompact) as string}
        footer={(
          <div className={css.footer}>
            <Button
              variant="ghost"
              size="sm"
              onClick={state.saving ? onCancelSave : onClose}
            >
              {t('modal.cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!canSubmit}
              onClick={onSubmit}
            >
              {state.saving ? t('save.saving') : t('save.confirm')}
            </Button>
          </div>
        )}
      >
        <div className={css.body}>
          <div className={css.field}>
            <label htmlFor={fileNameId} className={css.fieldLabel}>{t('save.fileName')}</label>
            <Input
              id={fileNameId}
              value={state.fileName}
              disabled={state.saving}
              placeholder={t('save.fileNamePlaceholder')}
              onChange={(event) => { onFileNameChange(event.currentTarget.value) }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && canSubmit) onSubmit()
              }}
            />
            {state.fileNameError && <p className={css.fieldError} role="alert">{t('save.fileNameInvalid')}</p>}
          </div>

          {state.readOnlyFallback && (
            <p className={css.notice} role="status">{t('save.scope.readOnlyFallback')}</p>
          )}

          {state.noWritableScope && (
            <p className={css.errorBanner} role="alert">{t('save.scope.unavailable')}</p>
          )}

          {state.error !== null && (
            <p className={css.errorBanner} role="alert">
              {t('save.failed', { message: typeof state.error === 'string' ? state.error : t(state.error.key) })}
            </p>
          )}

          {state.moreScopes && (
            <div className={css.folderNotice}>
              {state.scopePageFailed && <span role="alert">{t('save.scope.loadFailed')}</span>}
              <Button variant="ghost" size="sm" disabled={busy || state.loadingScopes} onClick={onLoadMoreScopes}>
                {state.scopePageFailed ? t('scope.retry') : t('computer.more')}
              </Button>
            </div>
          )}

          {!state.noWritableScope && (!state.scopePageFailed || hasScopes) && (
            <div className={hasScopes ? css.columns : css.singleColumn}>
              {hasScopes && (
                <DocumentDestinationPicker
                  label={t('save.scope.label')}
                  options={state.scopes.map(item => ({
                    value: item.key,
                    label: item.label,
                    ...(item.description === undefined ? {} : { description: item.description }),
                    kind: 'scope' as const,
                  }))}
                  value={state.selectedScopeKey ?? ''}
                  onChange={onSelectScope}
                  disabled={busy || state.loadingScopes}
                  searchPlaceholder={t('save.scope.search')}
                  emptyLabel={t('save.scope.empty')}
                  selectedLabel={name => t('destination.selected', { name })}
                />
              )}

              <div className={css.folderColumn}>
                {state.loadingFolders ? (
                  <p className={css.folderNotice} role="status">{t('save.folder.loading')}</p>
                ) : state.foldersError ? (
                  <div className={css.folderNotice} role="alert">
                    <span>{t('save.folder.loadFailed')}</span>
                    <Button variant="ghost" size="sm" onClick={onRetryFolders}>{t('scope.retry')}</Button>
                  </div>
                ) : (
                  <DocumentDestinationPicker
                    label={t('save.folder.label')}
                    options={state.folders.map(folder => ({
                      value: String(folder.id),
                      label: folder.label,
                      kind: 'folder' as const,
                    }))}
                    value={String(state.selectedDirectoryId)}
                    onChange={(value) => { onSelectFolder(value as UserDocDirectoryIdType) }}
                    disabled={busy}
                    searchPlaceholder={t('destination.searchFolders')}
                    emptyLabel={t('destination.empty')}
                    selectedLabel={name => t('destination.selected', { name })}
                  />
                )}

                {!state.loadingFolders && !state.foldersError && (
                  state.newFolderOpen ? (
                    <div className={css.field}>
                      <div className={css.newFolderRow}>
                        <Input
                          className={css.newFolderInput as string}
                          aria-label={t('save.folder.newPlaceholder')}
                          placeholder={t('save.folder.newPlaceholder')}
                          value={state.newFolderName}
                          disabled={busy}
                          onChange={(event) => { onNewFolderNameChange(event.currentTarget.value) }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') onCreateFolder()
                            if (event.key === 'Escape') onToggleNewFolder(false)
                          }}
                        />
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={onCreateFolder}
                        >
                          {t('save.folder.create')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => { onToggleNewFolder(false) }}
                        >
                          {t('modal.cancel')}
                        </Button>
                      </div>
                      {state.newFolderError && <p className={css.fieldError} role="alert">{t('save.folder.nameInvalid')}</p>}
                    </div>
                  ) : (
                    <div className={css.folderHeader}>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => { onToggleNewFolder(true) }}
                      >
                        <IconPlusOutline16 size={14} />
                        {t('save.folder.new')}
                      </Button>
                    </div>
                  )
                )}
              </div>
            </div>
          )}

          {state.saving && state.progress !== null && (
            <div className={css.progress}>
              <span className={css.progressLabel}>{progressText}</span>
              <div
                className={css.progressTrack}
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={state.progress.percent}
              >
                <div className={css.progressFill} style={{ width: `${String(state.progress.percent)}%` }} />
              </div>
            </div>
          )}
        </div>
      </Modal>

      {toast !== null && (
        <Toast
          key={`save-doc-toast-${String(toast.seq)}`}
          text={t('save.toast.saved', { name: toast.fileName, destination: toast.destinationLabel })}
          icon={<IconCheckOutline16 />}
          tone="success"
          holdMs={SAVE_TOAST_HOLD_MS}
          actions={[{
            label: t('save.toast.openDocuments'),
            onClick: () => {
              onDismissToast()
              onOpenDocuments()
            },
          }]}
          onDone={onDismissToast}
        />
      )}
    </>
  )
}
