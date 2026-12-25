/**
 * Dialog listing active time-bounded conversations shared directly with the
 * currently signed-in CoHarness user across personal and project spaces.
 */
import clsx from 'clsx'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { CollaborationDialog } from './CollaborationDialog.tsx'
import {
  formatLocalizedShareCountdown,
  sharedSessionUrl,
  type SessionShareView,
} from './session-shares-client.ts'
import type { CollaborationKey } from './locales.ts'
import css from './IncomingSharesDialog.module.css'

/** Props for the incoming shared-sessions inbox dialog. */
export interface IncomingSharesDialogProps {
  readonly open: boolean
  readonly items: readonly SessionShareView[]
  readonly now: number
  readonly t: (key: CollaborationKey, params?: Record<string, string | number>) => string
  readonly onRefresh: () => void
  readonly onClose: () => void
}

/**
 * Render active conversations shared with the current signed-in user.
 * @param props - dialog open state, incoming shares list, and navigation controls.
 * @returns incoming shares modal dialog.
 */
export function IncomingSharesDialog({
  open, items, now, t, onRefresh, onClose,
}: IncomingSharesDialogProps) {
  const active = items.filter(item => item.active && Date.parse(item.expiresAt) > now)

  return (
    <CollaborationDialog
      open={open}
      title={t('share.incoming.title')}
      description={t('share.incoming.description')}
      closeLabel={t('manager.close')}
      onClose={onClose}
      footer={(
        <>
          <Button variant="outline" onClick={onRefresh}>{t('scope.refresh')}</Button>
          <Button variant="outline" onClick={onClose}>{t('manager.close')}</Button>
        </>
      )}
    >
      {active.length === 0 ? (
        <p className={css.empty}>{t('share.incoming.empty')}</p>
      ) : (
        <div className={css.list}>
          {active.map((item) => {
            const url = sharedSessionUrl(item)
            const remaining = formatLocalizedShareCountdown(item.expiresAt, now, t)
            const scopeLabel = item.runtimeKind === 'project'
              ? (item.projectName ?? t('share.incoming.projectSpace'))
              : t('share.incoming.personalSpace')
            return (
              <div key={item.id} className={css.row}>
                <div className={css.meta}>
                  <div className={css.heading}>
                    <span>{item.sessionTitle || t('share.incoming.untitled')}</span>
                    <span className={clsx(css.badge, item.mode === 'rw' ? css.badgeRw : css.badgeRo)}>
                      {item.mode === 'rw' ? t('share.mode.rwShort') : t('share.mode.roShort')}
                    </span>
                  </div>
                  <div className={css.sub}>
                    {t('share.incoming.meta', {
                      sharer: item.sharerDisplayName,
                      space: scopeLabel,
                      remaining,
                    })}
                    {item.label ? ` · ${item.label}` : ''}
                  </div>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    window.open(url, '_blank', 'noopener,noreferrer')
                  }}
                >
                  {t('share.incoming.open')}
                </Button>
              </div>
            )
          })}
        </div>
      )}
    </CollaborationDialog>
  )
}
