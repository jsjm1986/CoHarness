/**
 * Conversation header action for time-bounded external session sharing.
 * Available in both Personal and Project collaboration spaces; highlights in
 * amber with remaining duration while active external shares exist.
 */
import clsx from 'clsx'
import { IconCollaborateOutline16, Tooltip, useMediaQuery } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { CollaborationSnapshot } from './collaboration-client.ts'
import {
  activeShareSummaryFor,
  formatLocalizedShareCountdown,
  type SessionSharesSnapshot,
} from './session-shares-client.ts'
import { canShareInCurrentSpace } from './SessionShareRowIndicators.tsx'
import type { NS } from './locales.ts'
import css from './SessionExternalShareAction.module.css'

/** Injected stores and opener for the header external-share trigger. */
export interface SessionExternalShareActionInjected {
  readonly hooks: {
    readonly collaboration: HostObservable<CollaborationSnapshot>
    readonly sessionShares: HostObservable<SessionSharesSnapshot>
  }
  readonly openShareDialog: (sessionId: SessionId) => void
}

/** Full props of the conversation header external-share button. */
export type SessionExternalShareActionProps =
  PropsRuntime<'conversation.session.header.actions'>
  & InjectFace<SessionExternalShareActionInjected>
  & PropsLocale<typeof NS>

/**
 * Render the time-bounded external share button in the conversation header.
 * @param props - session header slot props, reactive stores, and dialog opener.
 * @returns header button, or null in steward/read-only/external-share views.
 */
export function SessionExternalShareAction({
  sessionId, useCollaboration, useSessionShares, openShareDialog, t,
}: SessionExternalShareActionProps) {
  const compact = useMediaQuery('(max-width: 639px)')
  const collaboration = useCollaboration(snapshot => snapshot)
  const shares = useSessionShares(snapshot => snapshot)
  const runtimeId = collaboration.context?.environment?.id
  const summary = activeShareSummaryFor(shares, sessionId, runtimeId)

  if (summary?.canRevokeAll !== true && !canShareInCurrentSpace(collaboration, shares)) return null

  const remaining = summary === undefined
    ? ''
    : formatLocalizedShareCountdown(summary.latestExpiresAt, shares.now, t)

  const label = summary === undefined
    ? t('share.header.button')
    : summary.count > 1
      ? t('share.header.activeMulti', { count: summary.count, remaining })
      : t('share.header.activeSingle', { remaining })

  const button = (
    <button
      type="button"
      className={clsx(css.trigger, summary !== undefined && css.active)}
      aria-label={label}
      data-dsh-external-share-trigger={summary === undefined ? 'idle' : 'active'}
      onClick={() => { openShareDialog(sessionId) }}
    >
      <IconCollaborateOutline16 size={14} className={css.icon} aria-hidden />
      <span className={css.label}>{label}</span>
    </button>
  )

  return compact
    ? <Tooltip label={label} side="bottom" portal>{button}</Tooltip>
    : button
}
