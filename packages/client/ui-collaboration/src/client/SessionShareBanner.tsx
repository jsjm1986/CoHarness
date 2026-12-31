/**
 * In-conversation sharer notice, external-share persistent top strip,
 * expired-share terminal overlay, and shell.overlay host for the share dialog
 * and transient operation toasts.
 */
import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  Button, IconClockOutline16,
  IconWarningOutline16, Modal, Toast,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { CollaborationSnapshot, UserSummary } from './collaboration-client.ts'
import {
  activeShareSummaryFor,
  formatLocalizedShareCountdown,
  type CreateSessionSharePayload,
  type SessionShareCreatedView,
  type SessionShareListing,
  type SessionSharesSnapshot,
  type SessionShareView,
} from './session-shares-client.ts'
import { SessionShareDialog } from './SessionShareDialog.tsx'
import type { NS } from './locales.ts'
import { ShareModeIcon } from './SessionShareRowIndicators.tsx'
import css from './SessionShareBanner.module.css'

/** Injected dependencies for the sharer-side composer warning dock. */
export interface SharerWarningDockInjected {
  readonly hooks: {
    readonly collaboration: HostObservable<CollaborationSnapshot>
    readonly sessionShares: HostObservable<SessionSharesSnapshot>
  }
  readonly openShareDialog: (sessionId: SessionId) => void
  readonly revokeAllForSession: (sessionId: SessionId) => Promise<number>
  readonly showToast: (text: string, tone?: 'success' | 'error') => void
}

/** Full props of the sharer warning dock (`conversation.composer.dock`). */
export type SharerWarningDockProps =
  PropsRuntime<'conversation.composer.dock'>
  & InjectFace<SharerWarningDockInjected>
  & PropsLocale<typeof NS>

/**
 * Render a one-line share notice with manage and revoke actions when the
 * currently open conversation has active external shares.
 * @param props - active session props, reactive stores, and quick-revoke callbacks.
 * @returns warning dock element, or null when unshared.
 */
export function SharerSessionWarningDock({
  sessionId, useCollaboration, useSessionShares, openShareDialog, revokeAllForSession, showToast, t,
}: SharerWarningDockProps) {
  const [revoking, setRevoking] = useState(false)
  const runtimeId = useCollaboration(snapshot => snapshot.context?.environment?.id)
  const shares = useSessionShares(snapshot => snapshot)
  const summary = activeShareSummaryFor(shares, sessionId, runtimeId)

  if (summary === undefined) return null

  const remaining = formatLocalizedShareCountdown(summary.latestExpiresAt, shares.now, t)
  const modeLabel = summary.mode === 'rw' ? t('share.mode.rwShort') : t('share.mode.roShort')

  const handleRevokeAll = async (): Promise<void> => {
    setRevoking(true)
    try {
      const revoked = await revokeAllForSession(sessionId)
      if (revoked === 0) showToast(t('share.toast.noneActive'), 'error')
      else showToast(t('share.toast.revokedCount', { count: revoked }), 'success')
    } catch {
      showToast(t('share.error.generic'), 'error')
    } finally {
      setRevoking(false)
    }
  }

  return (
    <div className={css.sharerDock} role="status" data-dsh-sharer-warning="true">
      <span className={css.sharerSummary}>
        <ShareModeIcon mode={summary.mode} />
        <span>
          {t('share.dock.activeNotice', {
            mode: modeLabel,
            count: summary.count,
            remaining,
          })}
        </span>
      </span>
      {summary.canRevokeAll && <span className={css.sharerActions}>
        <Button
          variant="ghost"
          size="sm"
          disabled={revoking}
          onClick={() => { openShareDialog(sessionId) }}
        >
          {t('share.dock.manage')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className={css.revokeButton}
          disabled={revoking}
          onClick={() => { void handleRevokeAll() }}
        >
          {revoking ? t('share.list.revoking') : t('share.dock.revokeNow')}
        </Button>
      </span>}
    </div>
  )
}

/** Injected dependencies for the app-wide `shell.overlay` share host. */
export interface SessionShareOverlayInjected {
  readonly hooks: {
    readonly collaboration: HostObservable<CollaborationSnapshot>
    readonly sessionShares: HostObservable<SessionSharesSnapshot>
  }
  readonly openSharedSession: (sessionId: SessionId) => void
  readonly retryShare: () => void
  readonly leaveShare: () => Promise<void>
  readonly closeDialog: () => void
  readonly listForSession: (sessionId: SessionId, signal: AbortSignal) => Promise<SessionShareListing>
  readonly createShare: (input: CreateSessionSharePayload) => Promise<SessionShareCreatedView>
  readonly revokeShare: (shareId: string) => Promise<SessionShareView>
  readonly listUsers: () => Promise<readonly UserSummary[]>
  readonly showToast: (text: string, tone?: 'success' | 'error') => void
  readonly dismissToast: (id: number) => void
}

/** Full props of the `shell.overlay` share host. */
export type SessionShareOverlayProps =
  PropsRuntime<'shell.overlay'>
  & InjectFace<SessionShareOverlayInjected>
  & PropsLocale<typeof NS>

/**
 * App-wide `shell.overlay` host owning:
 * 1. The sharer `SessionShareDialog` (so it survives row-menu unmount).
 * 2. Transient share outcome `Toast`s (surviving dialog close).
 * 3. External recipient persistent countdown bar, session auto-open, and expired overlay.
 * @param props - overlay slot props, reactive stores, and share lifecycle callbacks.
 * @returns mounted overlay elements.
 */
export function SessionShareOverlay({
  useCollaboration, useSessionShares, openSharedSession, retryShare, leaveShare, closeDialog,
  listForSession, createShare, revokeShare, listUsers, showToast, dismissToast, t,
}: SessionShareOverlayProps) {
  const collaboration = useCollaboration(snapshot => snapshot)
  const shares = useSessionShares(snapshot => snapshot)
  const openedSessionRef = useRef<SessionId | null>(null)
  const [leaving, setLeaving] = useState(false)

  useEffect(() => {
    if (!shares.isShareView || typeof document === 'undefined') return
    document.documentElement.dataset.dshShareView = 'true'
    return () => {
      delete document.documentElement.dataset.dshShareView
    }
  }, [shares.isShareView])

  const notice = shares.shareViewStatus === 'error' ? 'unavailable'
    : shares.denial === 'viewer-disabled' ? 'disabled' : shares.denial ?? 'ended'
  const activeSessionId = shares.shareViewStatus === 'active' ? shares.shareContext?.sessionId : undefined
  useEffect(() => {
    if (activeSessionId === undefined || openedSessionRef.current === activeSessionId) return
    openedSessionRef.current = activeSessionId
    openSharedSession(activeSessionId)
  }, [activeSessionId, openSharedSession])

  const handleLeave = async (): Promise<void> => {
    if (leaving) return
    setLeaving(true)
    await leaveShare()
  }

  const shareContext = shares.shareContext
  const isRo = shareContext?.mode === 'ro'
  const activeToast = shares.toast

  return (
    <>
      {activeToast !== null && (
        <Toast
          key={activeToast.id}
          text={activeToast.text}
          {...(activeToast.tone === 'success' ? { tone: 'success' as const } : { icon: <IconWarningOutline16 /> })}
          onDone={() => { dismissToast(activeToast.id) }}
        />
      )}

      {shares.dialogTarget !== null && (
        <SessionShareDialog
          open
          sessionId={shares.dialogTarget.sessionId}
          sessionTitle={shares.dialogTarget.title}
          currentUserId={collaboration.context?.user.id}
          now={shares.now}
          t={t}
          listForSession={listForSession}
          createShare={createShare}
          revokeShare={revokeShare}
          listUsers={listUsers}
          onToast={showToast}
          onClose={closeDialog}
        />
      )}

      {shares.isShareView && shares.shareViewStatus === 'active' && shareContext !== undefined && (
        <div
          className={clsx(css.externalBar, isRo && css.externalBarRo)}
          role="region"
          aria-label={t('share.external.barAria')}
          data-dsh-share-banner="true"
        >
          <div className={css.externalInfo}>
            <span className={clsx(css.externalBadge, isRo && css.externalBadgeRo)}>
              <ShareModeIcon mode={isRo ? 'ro' : 'rw'} />
              <span>{isRo ? t('share.mode.roShort') : t('share.mode.rwShort')}</span>
            </span>
            <span className={css.externalMeta}>
              {t('share.external.grantedBy', { name: shareContext.sharerDisplayName })}
              {shareContext.projectName ? ` · ${shareContext.projectName}` : ''}
            </span>
            <span className={css.externalCountdown}>
              <IconClockOutline16 size={12} aria-hidden />{' '}
              {t('share.external.remaining', {
                remaining: formatLocalizedShareCountdown(shareContext.expiresAt, shares.now, t),
              })}
            </span>
          </div>
          <div className={css.externalActions}>
            <Button
              variant="outline"
              size="sm"
              disabled={leaving}
              onClick={() => { void handleLeave() }}
            >
              {t('share.external.leave')}
            </Button>
          </div>
        </div>
      )}

      {shares.isShareView && (shares.shareViewStatus === 'expired' || shares.shareViewStatus === 'error') && (
        <Modal
          open
          title={t(`share.external.${notice}Title`)}
          closeLabel={t('manager.close')}
          onClose={() => { void handleLeave() }}
          footer={(
            <>
              {shares.shareViewStatus === 'error' && <Button disabled={leaving} onClick={retryShare}>{t('manager.retry')}</Button>}
              <Button variant="primary" disabled={leaving} onClick={() => { void handleLeave() }}>
                {t('share.external.returnHome')}
              </Button>
            </>
          )}
        >
          <div className={css.expiredBody}>
            <p>{t(`share.external.${notice}Body`)}</p>
          </div>
        </Modal>
      )}
    </>
  )
}
