/** Organization governance page for time-bounded external session shares. */
import { useDeploymentContext } from '../deployment-context.tsx'
import { useEffect, useMemo, useState } from 'react'
import {
  AdminRequestError,
  listAdminSessionShares,
  revokeAdminSessionShare, revokeAdminArtifactShare, type AdminArtifactShare,
  updateAdminSessionSharePolicy,
  type AdminSessionShareItem,
  type AdminSessionSharePolicy,
} from '../api.ts'
import { Button, ConfirmDialog, ErrorBanner, Field, LoadingState, PageHeader, Section, StatusBadge } from '../components/ui.tsx'
import { adminLanguage, translateCopy } from '../language.ts'
import { zh as sharesZh, en as sharesEn } from './session-shares.copy.ts'

function formatTimestamp(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString()
}

export function SessionSharesPage() {
  const t = useMemo(() => translateCopy(adminLanguage(), { zh: sharesZh, en: sharesEn }), [])
  const deployment = useDeploymentContext()
  const [policy, setPolicy] = useState<AdminSessionSharePolicy | null>(null)
  const [draftDownloads, setDraftDownloads] = useState(true)
  const [draftEnabled, setDraftEnabled] = useState(true)
  const [draftGuest, setDraftGuest] = useState(true)
  const [draftPersonal, setDraftPersonal] = useState(true)
  const [draftRw, setDraftRw] = useState(true)
  const [draftMaxMinutes, setDraftMaxMinutes] = useState('1440')
  const [draftDefaultMinutes, setDraftDefaultMinutes] = useState('60')
  const [items, setItems] = useState<AdminSessionShareItem[]>([])
  const [artifacts, setArtifacts] = useState<AdminArtifactShare[]>([])
  const [includeInactive, setIncludeInactive] = useState(false)
  const [loading, setLoading] = useState(true)
  const [confirmOff, setConfirmOff] = useState(false)
  const [saving, setSaving] = useState(false)
  const [revoking, setRevoking] = useState(false)
  const [confirmTarget, setConfirmTarget] = useState<AdminSessionShareItem | AdminArtifactShare | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    void listAdminSessionShares(includeInactive, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        setPolicy(result.policy)
        setDraftDownloads(result.policy.allowDownloads)
        setDraftEnabled(result.policy.enabled)
        setDraftGuest(result.policy.allowGuestLinks)
        setDraftPersonal(result.policy.allowPersonalShares)
        setDraftRw(result.policy.allowRwShares)
        setDraftMaxMinutes(String(Math.round(result.policy.maxTtlSeconds / 60)))
        setDraftDefaultMinutes(String(Math.round(result.policy.defaultTtlSeconds / 60)))
        setArtifacts(result.artifacts ?? [])
        setItems(Array.isArray(result.items) ? result.items : [])
        setError('')
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : t('readFailed'))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => { controller.abort() }
  }, [includeInactive, reload, t])

  async function savePolicy(): Promise<void> {
    if (saving || loading || policy === null) return
    const maxMin = Number(draftMaxMinutes)
    const defaultMin = Number(draftDefaultMinutes)
    if (!Number.isSafeInteger(maxMin) || maxMin < 5 || maxMin > 10_080
      || !Number.isSafeInteger(defaultMin) || defaultMin < 5 || defaultMin > maxMin) {
      setError(t('invalidTtl'))
      return
    }
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const updated = await updateAdminSessionSharePolicy({
        expectedUpdatedAt: policy.updatedAt ?? null,
        enabled: draftEnabled,
        allowDownloads: draftDownloads,
        allowGuestLinks: draftGuest,
        allowPersonalShares: draftPersonal,
        allowRwShares: draftRw,
        maxTtlSeconds: maxMin * 60,
        defaultTtlSeconds: defaultMin * 60,
      })
      setPolicy(updated.policy)
      void deployment.refresh()
      setNotice(t('policySaved'))
      setReload(value => value + 1)
    } catch (cause: unknown) {
      setError(cause instanceof AdminRequestError && cause.status === 409
        ? t('policyConflict')
        : cause instanceof Error ? cause.message : t('readFailed'))
    } finally {
      setSaving(false)
    }
  }

  async function confirmRevoke(): Promise<void> {
    if (confirmTarget === null || revoking) return
    setRevoking(true)
    setError('')
    setNotice('')
    try {
      if ('filename' in confirmTarget) await revokeAdminArtifactShare(confirmTarget.id)
      else await revokeAdminSessionShare(confirmTarget.id)
      setConfirmTarget(null)
      setNotice(t('filename' in confirmTarget ? 'fileRevoked' : 'noticeRevoked'))
      setReload(value => value + 1)
    } catch (cause: unknown) {
      setConfirmTarget(null)
      setError(cause instanceof Error ? cause.message : t('readFailed'))
    } finally {
      setRevoking(false)
    }
  }

  return (
    <div className="page">
      <PageHeader title={t('pageTitle')} description={t('pageDescription')} />
      <ErrorBanner message={error} />
      {notice === '' ? null : <p role="status">{notice}</p>}

      <ConfirmDialog open={confirmOff} title={t('stopTitle')} description={t('toggleEnabledHelp')}
        pending={saving} confirmLabel={t('stopConfirm')} onClose={() => { setConfirmOff(false) }}
        onConfirm={() => { setConfirmOff(false); void savePolicy() }} />
      <Section title={t('sectionPolicy')}>
        {loading && policy === null ? <LoadingState label={t('loading')} /> : (
          <div className="formGrid">
            <label className="checkboxRow">
              <input type="checkbox" checked={draftDownloads} disabled={saving}
                onChange={event => { setDraftDownloads(event.target.checked) }} />
              <span><strong>{t('toggleDownloads')}</strong>
                <span className="muted"> — {t('toggleDownloadsHelp')}</span></span>
            </label>
            <label className="checkboxRow">
              <input
                type="checkbox"
                checked={draftEnabled}
                disabled={saving}
                onChange={event => { setDraftEnabled(event.target.checked) }}
              />
              <span>
                <strong>{t('toggleEnabled')}</strong>
                <span className="muted"> — {t('toggleEnabledHelp')}</span>
              </span>
            </label>
            <label className="checkboxRow">
              <input
                type="checkbox"
                checked={draftGuest}
                disabled={saving || !draftEnabled}
                onChange={event => { setDraftGuest(event.target.checked) }}
              />
              <span>
                <strong>{t('toggleGuest')}</strong>
                <span className="muted"> — {t('toggleGuestHelp')}</span>
              </span>
            </label>
            <label className="checkboxRow">
              <input
                type="checkbox"
                checked={draftPersonal}
                disabled={saving || !draftEnabled}
                onChange={event => { setDraftPersonal(event.target.checked) }}
              />
              <span>
                <strong>{t('togglePersonal')}</strong>
                <span className="muted"> — {t('togglePersonalHelp')}</span>
              </span>
            </label>
            <label className="checkboxRow">
              <input
                type="checkbox"
                checked={draftRw}
                disabled={saving || !draftEnabled}
                onChange={event => { setDraftRw(event.target.checked) }}
              />
              <span>
                <strong>{t('toggleRw')}</strong>
                <span className="muted"> — {t('toggleRwHelp')}</span>
              </span>
            </label>
            <Field label={t('maxTtlLabel')}>
              <input
                type="number"
                className="input"
                min={5}
                max={10080}
                value={draftMaxMinutes}
                disabled={saving}
                onChange={event => { setDraftMaxMinutes(event.target.value) }}
              />
            </Field>
            <Field label={t('defaultTtlLabel')}>
              <input
                type="number"
                className="input"
                min={5}
                max={10080}
                value={draftDefaultMinutes}
                disabled={saving}
                onChange={event => { setDraftDefaultMinutes(event.target.value) }}
              />
            </Field>
            <p className="muted">{t('ttlRangeHint')}</p>
            <div className="formActions">
              <Button variant="primary" disabled={saving || loading} onClick={() => { if (policy?.enabled && !draftEnabled) setConfirmOff(true); else void savePolicy() }}>
                {saving ? t('savingPolicy') : t('savePolicy')}
              </Button>
            </div>
          </div>
        )}
      </Section>

      <Section title={t('sectionShares')}>
        <div className="formActions">
          <label className="checkboxRow">
            <input
              type="checkbox"
              checked={includeInactive}
              onChange={event => { setIncludeInactive(event.target.checked) }}
            />
            <span>{t('includeInactive')}</span>
          </label>
          <Button disabled={loading} onClick={() => { setReload(value => value + 1) }}>
            {t('refresh')}
          </Button>
        </div>

        {loading ? <LoadingState label={t('loading')} /> : items.length === 0 ? (
          <p className="muted">{includeInactive ? t('emptyAll') : t('emptyActive')}</p>
        ) : (
          <div className="tableWrap stackedTable" role="region" aria-label={t('tableAria')} tabIndex={0}>
            <table className="dataTable" aria-label={t('tableAria')}>
              <thead>
                <tr>
                  <th>{t('colSharer')}</th>
                  <th>{t('colTarget')}</th>
                  <th>{t('colAudience')}</th>
                  <th>{t('colMode')}</th>
                  <th>{t('colWindow')}</th>
                  <th>{t('colStatus')}</th>
                  <th>{t('colActions')}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const statusTone = item.active ? 'warning' : item.revokedAt !== undefined ? 'danger' : 'neutral'
                  const statusLabel = item.active
                    ? t('statusActive')
                    : item.revokedAt !== undefined ? t('statusRevoked') : t('statusExpired')
                  const spaceLabel = item.runtimeKind === 'project'
                    ? t('spaceProject', { name: item.projectName ?? String(item.projectId ?? '') })
                    : t('spacePersonal')
                  const audienceLabel = item.audience === 'guest'
                    ? t(item.hasPasscode ? 'audienceGuestPasscode' : 'audienceGuest')
                    : t('audienceUser', {
                      name: item.targetDisplayName ?? '',
                      username: item.targetUsername ?? '',
                    })
                  return (
                    <tr key={item.id}>
                      <td data-label={t('colSharer')}>{item.sharerDisplayName} (@{item.sharerUsername})</td>
                      <td data-label={t('colTarget')}>
                        <div><strong>{item.sessionTitle || t('untitledSession')}</strong></div>
                        <div className="muted">{spaceLabel} · {item.nodeName}</div>
                      </td>
                      <td data-label={t('colAudience')}>
                        <div>{audienceLabel}</div>
                        <div className="muted">{item.tokenPrefix}…{item.label ? ` · ${item.label}` : ''}</div>
                      </td>
                      <td data-label={t('colMode')}>
                        <StatusBadge tone={item.mode === 'rw' ? 'warning' : 'neutral'}>
                          {item.mode === 'rw' ? t('modeRw') : t('modeRo')}
                        </StatusBadge>
                      </td>
                      <td data-label={t('colWindow')}>
                        <div>{formatTimestamp(item.expiresAt)}</div>
                        <div className="muted">
                          {t('entries', { count: String(item.accessCount) })}
                          {item.lastAccessorLabel ? ` · ${item.lastAccessorLabel}` : ''}
                        </div>
                      </td>
                      <td data-label={t('colStatus')}><StatusBadge tone={statusTone}>{statusLabel}</StatusBadge></td>
                      <td className="tableActionCell">
                        {item.active ? (
                          <Button
                            variant="danger"
                            disabled={revoking}
                            onClick={() => { setConfirmTarget(item) }}
                          >
                            {t('revoke')}
                          </Button>
                        ) : null}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section title={t('files')}>
        {!loading && artifacts.length === 0 && <p className="muted">{t('noFiles')}</p>}
        {artifacts.length > 0 && <div className="tableWrap stackedTable">
          <table className="dataTable" aria-label={t('files')}>
            <thead><tr>{(['colSharer','file','colAudience','colMode','colWindow','colStatus','colActions'] as const).map(key => <th key={key}>{t(key)}</th>)}</tr></thead>
            <tbody>{artifacts.map(row => <tr key={row.id}>
              <td data-label={t('colSharer')}>@{row.publisher}</td>
              <td data-label={t('file')}>{row.filename} · v{row.revision}
                <div className="muted">{t(row.syncIssue === 'retry' ? 'syncDelayed' : row.syncIssue === 'missing' ? 'syncStopped' : row.following ? 'following' : 'fixed')}</div></td>
              <td data-label={t('colAudience')}>{row.recipient ? '@' + row.recipient : t(row.audience === 'members' ? 'members' : row.protected ? 'audienceGuestPasscode' : 'audienceGuest')}</td>
              <td data-label={t('colMode')}>{t(row.downloadable ? policy?.allowDownloads === false ? 'downloadDisabled' : 'download' : 'modeRo')}</td>
              <td data-label={t('colWindow')}>{formatTimestamp(row.expiresAt)}<div className="muted">{t('visits', {count:String(row.accessCount)})}</div></td>
              <td data-label={t('colStatus')}><StatusBadge tone={row.active ? 'success' : 'neutral'}>{t(row.active ? 'statusActive' : row.revokedAt ? 'statusRevoked' : 'statusExpired')}</StatusBadge></td>
              <td className="tableActionCell">{row.active && <Button variant="danger" disabled={revoking} onClick={() => { setConfirmTarget(row) }}>{t('revoke')}</Button>}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      </Section>

      <ConfirmDialog
        open={confirmTarget !== null}
        title={t(confirmTarget && 'filename' in confirmTarget ? 'fileConfirm' : 'confirmTitle')}
        description={confirmTarget && 'filename' in confirmTarget ? t('fileWarning',{name: confirmTarget.filename}) : t('confirmDescription', {
          sharer: confirmTarget?.sharerDisplayName ?? '',
          session: confirmTarget?.sessionTitle || confirmTarget?.sessionId || '',
        })}
        confirmLabel={t('confirmAction')}
        pending={revoking}
        onConfirm={() => { void confirmRevoke() }}
        onClose={() => { if (!revoking) setConfirmTarget(null) }}
      />
    </div>
  )
}
