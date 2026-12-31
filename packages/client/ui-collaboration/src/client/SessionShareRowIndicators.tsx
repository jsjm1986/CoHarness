/**
 * Sidebar Session-row indicators and row-menu trigger for time-bounded external
 * session sharing: a trailing mode icon with its text label, hover-card expiry
 * details, and the `...` row menu entry. The leading slot stays with the row's
 * live status, so the mark keeps its place while a conversation runs.
 */
import { IconCollaborateOutline16, IconHandOverOutline16, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { CollaborationSnapshot } from './collaboration-client.ts'
import {
  activeShareSummaryFor,
  formatLocalizedShareCountdown,
  type SessionSharesSnapshot,
} from './session-shares-client.ts'
import type { NS } from './locales.ts'
import css from './SessionShareRowIndicators.module.css'

/** Shared hooks injected into every sidebar session-share row indicator. */
export interface SessionShareRowInjected {
  readonly hooks: {
    readonly collaboration: HostObservable<CollaborationSnapshot>
    readonly sessionShares: HostObservable<SessionSharesSnapshot>
  }
}

/** Injected share for the row `...` menu item opening the share management dialog. */
export interface SessionShareRowMenuInjected extends SessionShareRowInjected {
  readonly openShareDialog: (sessionId: SessionId, title: string) => void
}

/** Props for the trailing share label (`sidebar.session.row.trailing`). */
export type SessionShareRowTrailingProps =
  PropsRuntime<'sidebar.session.row.trailing'>
  & InjectFace<SessionShareRowInjected>
  & PropsLocale<typeof NS>

/** Props for the hover-card share details (`sidebar.session.row.hover`). */
export type SessionShareRowHoverProps =
  PropsRuntime<'sidebar.session.row.hover'>
  & InjectFace<SessionShareRowInjected>
  & PropsLocale<typeof NS>

/** Props for the row `...` menu share action (`sidebar.workspaces.session.menu.item`). */
export type SessionShareRowMenuProps =
  PropsRuntime<'sidebar.workspaces.session.menu.item'>
  & InjectFace<SessionShareRowMenuInjected>
  & PropsLocale<typeof NS>

/**
 * Decorative icon of a share mode: a handshake for collaboration, an offering hand for read-only access.
 * @param props - access granted by the share.
 * @returns the icon at text size.
 */
export function ShareModeIcon({ mode }: { readonly mode: 'ro' | 'rw' }) {
  const Icon = mode === 'rw' ? IconCollaborateOutline16 : IconHandOverOutline16
  return <Icon size={14} aria-hidden />
}

/**
 * Mode icon and text label in the trailing resting slot.
 * @param props - row session identity, reactive stores, and locale seat.
 * @returns the share label, or null when unshared.
 */
export function SessionShareRowTrailing({
  sessionId, useCollaboration, useSessionShares, t,
}: SessionShareRowTrailingProps) {
  const runtimeId = useCollaboration(snapshot => snapshot.context?.environment?.id)
  const shares = useSessionShares(snapshot => snapshot)
  const summary = activeShareSummaryFor(shares, sessionId, runtimeId)
  if (summary === undefined) return null
  const label = summary.mode === 'rw' ? t('share.row.badgeRw') : t('share.row.badgeRo')
  return (
    <span
      className={css.trailingLabel}
      data-dsh-shared-session="true"
      data-dsh-share-mode={summary.mode}
    >
      <ShareModeIcon mode={summary.mode} />
      {label}
    </span>
  )
}

/**
 * Hover-card summary line showing external share mode, count, and remaining window.
 * @param props - row session identity, reactive stores, and locale seat.
 * @returns hover-card share notice, or null when unshared.
 */
export function SessionShareRowHover({
  sessionId, useCollaboration, useSessionShares, t,
}: SessionShareRowHoverProps) {
  const runtimeId = useCollaboration(snapshot => snapshot.context?.environment?.id)
  const shares = useSessionShares(snapshot => snapshot)
  const summary = activeShareSummaryFor(shares, sessionId, runtimeId)
  if (summary === undefined) return null
  const remaining = formatLocalizedShareCountdown(summary.latestExpiresAt, shares.now, t)
  const modeLabel = summary.mode === 'rw' ? t('share.mode.rwShort') : t('share.mode.roShort')
  return (
    <div className={css.hoverShare} data-dsh-shared-session="true">
      <span className={css.hoverShareIcon}><ShareModeIcon mode={summary.mode} /></span>
      <span>
        {t('share.row.hoverSummary', {
          mode: modeLabel,
          count: summary.count,
          remaining,
        })}
      </span>
    </div>
  )
}

/**
 * Determine whether the current authenticated space allows external session sharing.
 * @param collaboration - active collaboration context snapshot.
 * @param shares - active session-shares store snapshot.
 * @returns true when the signed-in user may create or manage shares in this space.
 */
export function canShareInCurrentSpace(
  collaboration: CollaborationSnapshot,
  shares: SessionSharesSnapshot,
): boolean {
  if (shares.isShareView) return false
  if (!collaboration.contextVerified || collaboration.context === undefined) return false
  if (shares.policy !== undefined && !shares.policy.enabled) return false
  const scope = collaboration.context.scope
  if (scope.kind === 'personal') {
    return shares.policy === undefined || shares.policy.allowPersonalShares
  }
  if (scope.steward === true) return false
  return scope.mode === 'rw'
}

/**
 * Row `...` menu entry opening the time-bounded external share dialog for a session.
 * @param props - row session identity, menu open state, reactive stores, and action callback.
 * @returns a menu button, or null when sharing is unavailable in the current space.
 */
export function SessionShareRowMenuItem({
  sessionId, displayTitle, useMenuOpenState, useCollaboration, useSessionShares, openShareDialog, t,
}: SessionShareRowMenuProps) {
  const [, setMenuOpen] = useMenuOpenState()
  const collaboration = useCollaboration(snapshot => snapshot)
  const shares = useSessionShares(snapshot => snapshot)
  const runtimeId = collaboration.context?.environment?.id
  const summary = activeShareSummaryFor(shares, sessionId, runtimeId)
  if (summary?.canRevokeAll !== true && !canShareInCurrentSpace(collaboration, shares)) return null
  return (
    <MenuItemButton
      icon={<IconCollaborateOutline16 />}
      onSelect={() => {
        setMenuOpen(false)
        openShareDialog(sessionId, displayTitle)
      }}
    >
      {summary === undefined
        ? t('share.action.create')
        : t('share.action.manageCount', { count: summary.count })}
    </MenuItemButton>
  )
}
