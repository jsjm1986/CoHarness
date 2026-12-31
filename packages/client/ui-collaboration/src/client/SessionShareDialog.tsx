/**
 * Sharer management dialog for creating and revoking time-bounded external
 * session shares (both registered visitor links and named-user grants).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import clsx from 'clsx'
import {
  Button, IconClockOutline16, IconCopyOutline16, IconLinkOutline14,
  IconShieldAlertOutline16, IconUsersOutline16,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { UserSummary } from './collaboration-client.ts'
import { CollaborationDialog } from './CollaborationDialog.tsx'
import {
  formatLocalizedShareCountdown,
  SessionShareRequestError,
  type CreateSessionSharePayload,
  type SessionShareAudience,
  type SessionShareCreatedView,
  type SessionShareMode,
  type SessionShareListing,
  type SessionSharePolicy,
  type SessionShareView,
} from './session-shares-client.ts'
import type { CollaborationKey } from './locales.ts'
import css from './SessionShareDialog.module.css'

const PRESET_MINUTES = [15, 60, 240, 1440] as const

/** Props for the time-bounded session share management dialog. */
export interface SessionShareDialogProps {
  readonly open: boolean
  readonly sessionId: SessionId
  readonly sessionTitle: string
  readonly currentUserId?: number | undefined
  readonly now: number
  readonly t: (key: CollaborationKey, params?: Record<string, string | number>) => string
  readonly listForSession: (sessionId: SessionId, signal: AbortSignal) => Promise<SessionShareListing>
  readonly createShare: (input: CreateSessionSharePayload) => Promise<SessionShareCreatedView>
  readonly revokeShare: (shareId: string) => Promise<SessionShareView>
  readonly listUsers: () => Promise<readonly UserSummary[]>
  readonly onToast: (text: string, tone?: 'success' | 'error') => void
  readonly onClose: () => void
}

function errorCopy(
  error: unknown,
  t: (key: CollaborationKey, params?: Record<string, string | number>) => string,
): string {
  if (error instanceof SessionShareRequestError) {
    switch (error.code) {
      case 'share-disabled': return t('share.error.disabled')
      case 'share-guest-disabled': return t('share.error.guestDisabled')
      case 'share-personal-disabled': return t('share.error.personalDisabled')
      case 'share-rw-disabled': return t('share.error.rwDisabled')
      case 'share-steward-forbidden': return t('share.error.stewardForbidden')
      case 'invalid-passcode': return t('share.error.invalidPasscode')
      case 'invalid-share-ttl': return t('share.error.invalidTtl')
      case 'target-user-not-found': return t('share.error.userNotFound')
      case 'cannot-share-subagent': return t('share.error.subagent')
      case 'forbidden': return t('share.error.forbidden')
      default: return error.message || t('share.error.generic')
    }
  }
  return t('share.error.generic')
}

/**
 * Dialog for creating new time-bounded share links or named-user grants and
 * inspecting/revoking existing grants on one conversation.
 * @param props - target session, transport callbacks, and localized copy seat.
 * @returns the share management modal dialog.
 */
export function SessionShareDialog({
  open, sessionId, sessionTitle, currentUserId, now, t,
  listForSession, createShare, revokeShare, listUsers, onToast, onClose,
}: SessionShareDialogProps) {
  const [canCreate, setCanCreate] = useState(false)
  const [policy, setPolicy] = useState<SessionSharePolicy | null>(null)
  const [items, setItems] = useState<readonly SessionShareView[]>([])
  const [users, setUsers] = useState<readonly UserSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [created, setCreated] = useState<SessionShareCreatedView | null>(null)

  const [audience, setAudience] = useState<SessionShareAudience>('guest')
  const [targetUserId, setTargetUserId] = useState<string>('')
  const [mode, setMode] = useState<SessionShareMode>('rw')
  // Null until the user picks a duration, so the policy's default applies whenever it arrives.
  const [chosenMinutes, setDurationMinutes] = useState<number | null>(null)
  const [passcode, setPasscode] = useState('')
  const [label, setLabel] = useState('')

  const reload = useCallback((signal: AbortSignal) => {
    setLoading(true)
    setCanCreate(false)
    setItems([])
    setError(null)
    void listForSession(sessionId, signal)
      .then((result) => {
        if (signal.aborted) return
        setPolicy(result.policy)
        setCanCreate(result.canCreate)
        if (result.canCreate && result.policy.enabled) {
          void listUsers().then((list) => {
            if (!signal.aborted) setUsers(list.filter(entry => entry.id !== currentUserId))
          }).catch(() => { if (!signal.aborted) setUsers([]) })
        }
        setItems(result.items)
        if (!result.policy.allowGuestLinks) setAudience('user')
        if (!result.policy.allowRwShares) setMode('ro')
      })
      .catch((err: unknown) => {
        if (!signal.aborted) setError(errorCopy(err, t))
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false)
      })
  }, [listForSession, listUsers, currentUserId, sessionId, t])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setCreated(null)
    setUsers([])
    setTargetUserId('')
    setPasscode('')
    setLabel('')
    setDurationMinutes(null)
    reload(controller.signal)
    return () => { controller.abort() }
  }, [open, reload])

  const maxMinutes = policy === null ? 1440 : Math.max(5, Math.floor(policy.maxTtlSeconds / 60))
  const durationMinutes = chosenMinutes
    ?? (policy === null ? 60 : Math.max(5, Math.min(maxMinutes, Math.round(policy.defaultTtlSeconds / 60))))
  const availablePresets = useMemo(
    () => PRESET_MINUTES.filter(minutes => minutes <= maxMinutes),
    [maxMinutes],
  )

  const handleCreate = async (maxTtlSeconds: number): Promise<void> => {
    const ttlSeconds = Math.round(durationMinutes * 60)
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 300 || ttlSeconds > maxTtlSeconds) {
      setError(t('share.error.invalidTtl'))
      return
    }
    const parsedTargetUser = audience === 'user' ? Number(targetUserId) : undefined
    if (audience === 'user' && (parsedTargetUser === undefined || !Number.isSafeInteger(parsedTargetUser) || parsedTargetUser <= 0)) {
      setError(t('share.error.selectUser'))
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const result = await createShare({
        sessionId: String(sessionId),
        ...(sessionTitle.trim() === '' ? {} : { sessionTitle: sessionTitle.trim() }),
        audience,
        ...(parsedTargetUser === undefined ? {} : { targetUserId: parsedTargetUser }),
        mode,
        ttlSeconds,
        ...(audience === 'guest' && passcode.trim() !== '' ? { passcode: passcode.trim() } : {}),
        ...(label.trim() !== '' ? { label: label.trim() } : {}),
      })
      setCreated(result)
      setPasscode('')
      setLabel('')
      setItems(prev => [result.share, ...prev])
      onToast(t('share.toast.created'), 'success')
    } catch (err: unknown) {
      setError(errorCopy(err, t))
    } finally {
      setSubmitting(false)
    }
  }

  const handleCopyLink = async (sharePath: string): Promise<void> => {
    const fullUrl = `${window.location.origin}${sharePath}`
    try {
      await navigator.clipboard.writeText(fullUrl)
      onToast(t('share.toast.copied'), 'success')
    } catch {
      onToast(t('share.toast.copyFailed'), 'error')
    }
  }

  const handleRevoke = async (shareId: string): Promise<void> => {
    setRevokingId(shareId)
    setError(null)
    try {
      const updated = await revokeShare(shareId)
      setItems(prev => prev.map(item => (item.id === shareId ? updated : item)))
      if (created?.share.id === shareId) setCreated(null)
      onToast(t('share.toast.revoked'), 'success')
    } catch (err: unknown) {
      setError(errorCopy(err, t))
      onToast(errorCopy(err, t), 'error')
    } finally {
      setRevokingId(null)
    }
  }

  const activeItems = items.filter(item => item.active && Date.parse(item.expiresAt) > now)
  const inactiveItems = items.filter(item => !item.active || Date.parse(item.expiresAt) <= now)
  const fullCreatedUrl = created === null
    ? ''
    : `${window.location.origin}${created.sharePath}`

  return (
    <CollaborationDialog
      open={open}
      title={t('share.dialog.title')}
      description={sessionTitle.trim() === '' ? t('share.dialog.description') : sessionTitle}
      closeLabel={t('manager.close')}
      onClose={onClose}
      busy={submitting || revokingId !== null}
      footer={(
        <Button variant="outline" disabled={submitting} onClick={onClose}>
          {t('manager.close')}
        </Button>
      )}
    >
      <div className={css.stack}>
        {error !== null && <div className={css.error} role="alert">{error}</div>}

        {created !== null && (
          <div key={created.share.id} className={css.receipt} data-dsh-share-receipt="true">
            <div className={css.receiptHeader}>
              <div className={css.receiptTitle}>
                <IconLinkOutline14 size={14} aria-hidden />
                <span>{t('share.receipt.title')}</span>
              </div>
              <Button
                autoFocus
                variant="primary"
                size="sm"
                icon={<IconCopyOutline16 size={14} />}
                onClick={() => { void handleCopyLink(created.sharePath) }}
              >
                {t('share.receipt.copy')}
              </Button>
            </div>
            <span className={css.receiptUrl}>{fullCreatedUrl}</span>
            <p className={css.receiptHint}>{t('share.receipt.onceHint')}</p>
          </div>
        )}

        {policy?.enabled === false ? (
          <div className={css.riskBanner} role="status">
            <IconShieldAlertOutline16 size={16} className={css.riskIcon} aria-hidden />
            <span>{t('share.error.disabled')}</span>
          </div>
        ) : policy === null || !canCreate ? (loading || error !== null ? null : <p className={css.empty}>{t('share.form.noCreate')}</p>) : (
          <section className={css.section}>
            <h3 className={css.sectionTitle}>{t('share.form.heading')}</h3>

            <div className={css.segmented} role="radiogroup" aria-label={t('share.form.audience')}>
              <button
                type="button"
                role="radio"
                aria-checked={audience === 'guest'}
                disabled={!policy.allowGuestLinks}
                className={clsx(css.optionCard, audience === 'guest' && css.optionSelected)}
                onClick={() => { setAudience('guest') }}
              >
                <span className={css.optionHeading}>
                  <IconLinkOutline14 size={14} aria-hidden />
                  {t('share.audience.guest')}
                </span>
                <span className={css.optionDesc}>{t('share.audience.guestDesc')}</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={audience === 'user'}
                className={clsx(css.optionCard, audience === 'user' && css.optionSelected)}
                onClick={() => { setAudience('user') }}
              >
                <span className={css.optionHeading}>
                  <IconUsersOutline16 size={14} aria-hidden />
                  {t('share.audience.user')}
                </span>
                <span className={css.optionDesc}>{t('share.audience.userDesc')}</span>
              </button>
            </div>

            {audience === 'user' && (
              <label className={css.field}>
                <span className={css.fieldLabel}>{t('share.form.targetUser')}</span>
                <select
                  className={css.select}
                  value={targetUserId}
                  onChange={(event) => { setTargetUserId(event.target.value) }}
                >
                  <option value="">{t('share.form.selectUserPlaceholder')}</option>
                  {users.map(entry => (
                    <option key={entry.id} value={String(entry.id)}>
                      {entry.displayName} (@{entry.username})
                    </option>
                  ))}
                </select>
              </label>
            )}

            <div className={css.segmented} role="radiogroup" aria-label={t('share.form.permission')}>
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'ro'}
                className={clsx(css.optionCard, mode === 'ro' && css.optionSelected)}
                onClick={() => { setMode('ro') }}
              >
                <span className={css.optionHeading}>{t('share.mode.roTitle')}</span>
                <span className={css.optionDesc}>{t('share.mode.roDesc')}</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'rw'}
                disabled={!policy.allowRwShares}
                className={clsx(css.optionCard, mode === 'rw' && css.optionSelectedWarn)}
                onClick={() => { setMode('rw') }}
              >
                <span className={css.optionHeading}>{t('share.mode.rwTitle')}</span>
                <span className={css.optionDesc}>{t('share.mode.rwDesc')}</span>
              </button>
            </div>

            <div
              className={clsx(css.guideCard, mode === 'rw' && css.guideCardWarn)}
              data-dsh-share-guide={mode}
            >
              <div className={css.guideHeader}>
                <IconShieldAlertOutline16 size={15} className={css.riskIcon} aria-hidden />
                <span>{mode === 'rw' ? t('share.guide.rwTitle') : t('share.guide.roTitle')}</span>
              </div>
              <dl className={css.guideList}>
                <div className={css.guideRow}>
                  <dt className={css.guideTerm}>{t('share.guide.scenariosLabel')}</dt>
                  <dd className={css.guideDetail}>
                    {mode === 'rw' ? t('share.guide.rwScenarios') : t('share.guide.roScenarios')}
                  </dd>
                </div>
                <div className={css.guideRow}>
                  <dt className={css.guideTerm}>{t('share.guide.benefitsLabel')}</dt>
                  <dd className={css.guideDetail}>
                    {mode === 'rw' ? t('share.guide.rwBenefits') : t('share.guide.roBenefits')}
                  </dd>
                </div>
                <div className={css.guideRow}>
                  <dt className={css.guideTerm}>{t('share.guide.risksLabel')}</dt>
                  <dd className={mode === 'rw' ? css.guideRiskDetail : css.guideDetail}>
                    {mode === 'rw' ? t('share.guide.rwRisks') : t('share.guide.roRisks')}
                  </dd>
                </div>
              </dl>
            </div>

            <div className={css.field}>
              <span className={css.fieldLabel}>{t('share.form.duration')}</span>
              <div className={css.chips}>
                {availablePresets.map(minutes => (
                  <button
                    key={minutes}
                    type="button"
                    className={clsx(css.chip, durationMinutes === minutes && css.chipActive)}
                    onClick={() => { setDurationMinutes(minutes) }}
                  >
                    {minutes < 60
                      ? t('share.time.minutes', { n: minutes })
                      : t('share.time.hours', { n: Math.round(minutes / 60) })}
                  </button>
                ))}
                <label className={css.customDuration}>
                  <IconClockOutline16 size={14} aria-hidden />
                  <input
                    type="number"
                    className={css.customInput}
                    min={5}
                    max={maxMinutes}
                    value={durationMinutes}
                    aria-label={t('share.form.customMinutes')}
                    onChange={(event) => { setDurationMinutes(Number(event.target.value)) }}
                  />
                  <span>{t('share.form.minutesUnit')}</span>
                </label>
              </div>
            </div>

            <div className={css.fieldRow}>
              {audience === 'guest' && (
                <label className={css.field}>
                  <span className={css.fieldLabel}>{t('share.form.passcode')}</span>
                  <input
                    type="password"
                    className={css.input}
                    maxLength={128}
                    value={passcode}
                    placeholder={t('share.form.passcodePlaceholder')}
                    onChange={(event) => { setPasscode(event.target.value) }}
                  />
                </label>
              )}
              <label className={css.field}>
                <span className={css.fieldLabel}>{t('share.form.label')}</span>
                <input
                  type="text"
                  className={css.input}
                  maxLength={120}
                  value={label}
                  placeholder={t('share.form.labelPlaceholder')}
                  onChange={(event) => { setLabel(event.target.value) }}
                />
              </label>
            </div>

            <div className={css.formActions}>
              <Button
                variant="primary"
                disabled={submitting || loading}
                onClick={() => { void handleCreate(policy.maxTtlSeconds) }}
              >
                {submitting ? t('share.form.creating') : t('share.form.submit')}
              </Button>
            </div>
          </section>
        )}

        <hr className={css.divider} />

        <section className={css.section}>
          <h3 className={css.sectionTitle}>
            {t('share.list.activeHeading', { count: activeItems.length })}
          </h3>
          {loading && items.length === 0 ? (
            <p className={css.empty}>{t('manager.loading')}</p>
          ) : activeItems.length === 0 ? (
            <p className={css.empty}>{t('share.list.empty')}</p>
          ) : (
            <div className={css.list}>
              {activeItems.map(item => (
                <div key={item.id} className={clsx(css.grantRow, css.grantActive)}>
                  <div className={css.grantMeta}>
                    <div className={css.grantHeading}>
                      <span>
                        {item.audience === 'guest'
                          ? t('share.audience.guest')
                          : `${item.targetDisplayName ?? ''} (@${item.targetUsername ?? ''})`}
                      </span>
                      <span className={clsx(css.badge, item.mode === 'rw' ? css.badgeRw : css.badgeRo)}>
                        {item.mode === 'rw' ? t('share.mode.rwShort') : t('share.mode.roShort')}
                      </span>
                      {item.hasPasscode && (
                        <span className={clsx(css.badge, css.badgeInactive)}>{t('share.list.passcodeSet')}</span>
                      )}
                    </div>
                    <div className={css.grantSub}>
                      {t('share.list.remaining', {
                        remaining: formatLocalizedShareCountdown(item.expiresAt, now, t),
                        count: item.accessCount,
                      })}
                      {item.lastAccessorLabel ? ` · ${item.lastAccessorLabel}` : ''}
                      {item.label ? ` · ${item.label}` : ''}
                      {` · ${item.tokenPrefix}…`}
                    </div>
                  </div>
                  {item.canRevoke === true && <Button
                    variant="outline"
                    size="sm"
                    className={css.dangerButton}
                    disabled={revokingId !== null}
                    onClick={() => { void handleRevoke(item.id) }}
                  >
                    {revokingId === item.id ? t('share.list.revoking') : t('share.list.revoke')}
                  </Button>}
                </div>
              ))}
            </div>
          )}

          {inactiveItems.length > 0 && (
            <>
              <h3 className={css.sectionTitle}>
                {t('share.list.historyHeading', { count: inactiveItems.length })}
              </h3>
              <div className={css.list}>
                {inactiveItems.slice(0, 10).map(item => (
                  <div key={item.id} className={css.grantRow}>
                    <div className={css.grantMeta}>
                      <div className={css.grantHeading}>
                        <span>
                          {item.audience === 'guest'
                            ? t('share.audience.guest')
                            : `${item.targetDisplayName ?? ''} (@${item.targetUsername ?? ''})`}
                        </span>
                        <span className={clsx(css.badge, css.badgeInactive)}>
                          {item.revokedAt !== undefined ? t('share.status.revoked') : t('share.status.expired')}
                        </span>
                      </div>
                      <div className={css.grantSub}>
                        {t('share.list.historyMeta', { count: item.accessCount, prefix: item.tokenPrefix })}
                        {item.label ? ` · ${item.label}` : ''}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      </div>
    </CollaborationDialog>
  )
}
