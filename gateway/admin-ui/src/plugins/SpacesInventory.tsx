/** The cross-space plugin inventory: every space's reported composition, expandable to its bundles and live entries. */
import { ChevronRight, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { compareProfile, type PluginDiagnosis, type ProfileComparison } from '../../../src/plugin-diagnostics.ts'
import {
  pluginInventoryList, pluginManagementSaveState, pluginManagementState, type PluginDesiredState, type PluginInventoryBundle,
  type PluginInventoryLocalizedText, type PluginInventoryPlugin, type PluginInventorySpaceRow,
} from '../api.ts'
import { Button, ErrorBanner, Section, StatusBadge } from '../components/ui.tsx'
import { adminLanguage } from '../language.ts'
import { packageText, resolveLocalized, rowText, type Translate } from './presentation.ts'
import type { PluginManagerLocaleKey } from './locales.ts'

/** The status badge one reported fiber phase maps to. */
const PHASE_KEYS: Record<string, PluginManagerLocaleKey> = {
  pending: 'rowPhasePending',
  loading: 'rowPhaseLoading',
  active: 'rowPhaseActive',
  failed: 'rowPhaseFailed',
  unloading: 'rowPhaseUnloading',
}

type ResolveInventoryText = (text: PluginInventoryLocalizedText) => string | undefined

/** One reported fiber phase as a badge; unmapped values read verbatim. */
function PhaseBadge({ phase, t }: { readonly phase: string | null; readonly t: Translate }) {
  if (phase === null) return <span className="muted">{t('listNoLiveEntry')}</span>
  const key = PHASE_KEYS[phase]
  return <StatusBadge tone={phase === 'failed' ? 'danger' : phase === 'active' ? 'success' : 'neutral'}>
    {key === undefined ? phase : t(key)}
  </StatusBadge>
}

/** The install-source kind a reported spec reads as: registry, git, local path, or archive. */
function sourceLabel(source: string | undefined, t: Translate): string {
  if (source === undefined) return t('sourceProvided')
  if (/\.(tgz|tar\.gz)(#|$)/u.test(source)) return t('sourceArchive')
  if (/^(?:file|link):/u.test(source) || /^[~/]/u.test(source) || /^[A-Za-z]:[\\/]/u.test(source)) return t('sourceLocal')
  if (/^(?:git[+@:]|github:|gitlab:|bitbucket:|sourcehut:)/u.test(source) || /\.git(?:#|$)/u.test(source)) return t('sourceGit')
  return t('sourceRegistry')
}

/** A reported bundle's install source and version alongside the live phases of its declared rows. */
function BundleCard({ bundle, live, resolveText, t }: {
  readonly bundle: PluginInventoryBundle
  readonly live: ReadonlyMap<string, PluginInventoryPlugin>
  readonly resolveText: ResolveInventoryText
  readonly t: Translate
}) {
  const text = packageText({ name: bundle.name, ...(bundle.meta === undefined ? {} : { meta: bundle.meta }) }, resolveText)
  return <div className="spaceBundle">
    <div className="spaceBundleHead">
      <strong>{text.title}</strong>
      {bundle.version === undefined ? null : <span className="muted">@{bundle.version}</span>}
      <StatusBadge tone="info">{sourceLabel(bundle.source, t)}</StatusBadge>
      {bundle.enabled ? null : <StatusBadge>{t('partOff')}</StatusBadge>}
      {bundle.error === undefined ? null : <StatusBadge tone="danger">{t('statusProblem')}</StatusBadge>}
    </div>
    <div className="muted spaceBundleSub">
      <code>{bundle.name}</code>
      {text.description === undefined ? null : <span>{text.description}</span>}
    </div>
    {bundle.rows.length === 0 ? null : <ul className="spaceBundleRows">
      {bundle.rows.map((row) => {
        const entry = row.entryId === undefined ? undefined : live.get(row.entryId)
        const rowDisplay = rowText({ moduleName: row.moduleName, ...(row.meta === undefined ? {} : { meta: row.meta }) }, resolveText)
        return <li key={row.rowId}>
          <span className="spaceRowTitle" title={row.moduleName}>{rowDisplay.title}</span>
          {entry === undefined ? <span className="muted">{t('listNoLiveEntry')}</span> : <PhaseBadge phase={entry.fiberPhase} t={t} />}
          {entry !== undefined && entry.enabled ? null : entry === undefined ? null : <StatusBadge>{t('partOff')}</StatusBadge>}
        </li>
      })}
    </ul>}
  </div>
}

/** The saved desired-state composition a space shows while it has never reported an inventory. */
function SavedComposition({ desired, t }: { readonly desired: PluginDesiredState; readonly t: Translate }) {
  return <div className="spaceBundle">
    <div className="spaceBundleHead"><StatusBadge tone="warning">{t('spacesSavedOnly')}</StatusBadge></div>
    {desired.bundles.length === 0 ? null : <p className="muted">{t('spacesSavedBundles', { names: desired.bundles.join(t('registryListSeparator')) })}</p>}
    {desired.entries.length === 0 ? null : <ul className="spaceBundleRows">
      {desired.entries.map(entry => <li key={entry.id}>
        <span className="spaceRowTitle">{entry.name ?? entry.id}</span>
        {entry.disabled ? <StatusBadge>{t('partOff')}</StatusBadge> : null}
      </li>)}
    </ul>}
  </div>
}

const issues = {
  runtime: ['issueRuntime', 'runtimeAdvice'], plugin: ['issuePlugin', 'pluginAdvice'],
  unconfirmed: ['issueUnconfirmed', 'unconfirmedAdvice'], pending: ['issuePending', 'pendingAdvice'],
} as const
const stopLabels = {
  manual: 'spaceStoppedManual', idle: 'spaceStoppedIdle', shutdown: 'spaceStoppedShutdown',
  'access-change': 'spaceStoppedAccess', failed: 'spaceStopped',
} as const
const profileLabels = {
  changed: 'profileChanged', unknown: 'profileUnknown', unmanaged: 'profileUnmanaged',
  match: 'profileMatch', different: 'profileDifferent',
} as const

const protectionReasons = {
  'readiness-timeout': 'protectionTimeout', 'process-exited': 'protectionExit', interrupted: 'protectionInterrupted',
  cancelled: 'protectionHot', failed: 'protectionHot', 'profile-changed': 'protectionFiles',
} as const

function protectionAdvice(diagnosis: PluginDiagnosis): PluginManagerLocaleKey | undefined {
  const guard = diagnosis.protection
  if (!guard) return undefined
  if (guard.phase === 'pending') return 'protectionPending'
  if (guard.phase === 'testing') return 'protectionTesting'
  if (guard.phase === 'editing' && diagnosis.observed === 'ready') return 'protectionEditing'
  return guard.reason ? protectionReasons[guard.reason] : 'protectionAdvice'
}

type RetryAction = { disabled: boolean; saving: boolean; submit: () => Promise<void> }

function Diagnosis({ row, diagnosis, t, retry }: {
  row: PluginInventorySpaceRow; diagnosis: PluginDiagnosis; t: Translate; retry?: RetryAction
}) {
  const { kind, id, runtimeId, steward } = row.target
  const [comparison, setComparison] = useState<ProfileComparison>()
  const advice = protectionAdvice(diagnosis)
  const profile = steward ? 'profileFixed' : comparison ? profileLabels[comparison.profile] : 'profileCheck'
  const change = comparison?.switchChange
  useEffect(() => {
    if (steward) return
    if (!runtimeId) { setComparison({ profile: 'unknown' }); return }
    const abort = new AbortController()
    void pluginManagementState(kind, id, abort.signal, runtimeId).then(state => {
      if (!abort.signal.aborted) setComparison(compareProfile({ ...row, diagnosis }, state))
    }).catch(() => { if (!abort.signal.aborted) setComparison({ profile: 'unknown' }) })
    return () => abort.abort()
  }, [diagnosis, row, kind, id, runtimeId, steward])
  const { issue, report, reportGeneration, savedRevision, appliedRevision } = diagnosis
  const reportKey = { current: 'currentReport', historical: 'oldReport', missing: 'spacesNoReport', unreadable: 'badReport' } as const
  const failed = row.inventory?.plugins.filter(entry => entry.fiberPhase === 'failed') ?? []
  const errors = row.inventory?.bundles.filter(bundle => bundle.error) ?? []
  return <div className="spaceDiagnosis">
    {advice ? <strong>{t(advice)}</strong> : issue && <strong>{t(issues[issue][1])}</strong>}
    <div className="spaceFacts muted">
      <span>{t('spaceGeneration', { value: String(row.generation) })}</span>
      <span>{t(reportKey[report], { value: String(reportGeneration) })}</span>
      {steward || savedRevision === '0' ? null : <span>{t('revisionPair', { saved: savedRevision, applied: appliedRevision })}</span>}
    </div>
    <div role="status" className={profile === 'profileDifferent' ? 'spaceDifference' : undefined}>{t(profile)}</div>
    {change && <div>{t('switchChange', {
      id: change.id, saved: t(change.savedEnabled ? 'boolOn' : 'boolOff'), file: t(change.fileEnabled ? 'boolOn' : 'boolOff'),
    })}</div>}
    {retry && comparison?.profile === 'match' && <div>
      <Button type="button" disabled={retry.disabled} loading={retry.saving} onClick={() => void retry.submit()}>
        {t('protectionRetry')}
      </Button>
    </div>}
    {report === 'current' && failed.length > 0 && <div>{t('failedEntries')} · {failed.map(entry => entry.entryId).join(', ')}</div>}
    {report === 'current' && errors.length > 0 && <div>{t('bundleErrors')} · {errors.map(bundle => bundle.name).join(', ')}</div>}
  </div>
}

/** One space's collapsible card: headline summary plus its bundle inventory or saved-state fallback. */
function SpaceCard({ row, resolveText, t, onPick, focused, retry }: {
  readonly retry?: RetryAction
  readonly focused: boolean
  readonly row: PluginInventorySpaceRow
  readonly resolveText: ResolveInventoryText
  readonly t: Translate
  readonly onPick: (key: string, runtimeId?: PluginInventorySpaceRow['target']['runtimeId']) => void
}) {
  const inventory = row.inventory
  const d = row.diagnosis
  const issue = d?.issue
  const phase = d?.protection?.phase
  const awaiting = phase === 'pending' && (issue === 'pending' || (issue === 'runtime' && d?.observed === 'stopped'))
  const paused = phase === 'paused' || phase === 'unknown' || (!row.live && phase === 'editing')
  const failed = d ? (d.report === 'current' ? d.failedEntries : 0) : inventory?.plugins.filter(plugin => plugin.fiberPhase === 'failed').length ?? 0
  const stateLabel = d?.observed === 'starting' ? 'spaceStarting' : d?.observed === 'stopping' ? 'spaceStopping'
    : d?.stopReason ? stopLabels[d.stopReason] : 'spaceStopped'
  const live = useMemo(() => new Map((inventory?.plugins ?? []).map(plugin => [plugin.entryId, plugin])), [inventory])
  const [expanded, setExpanded] = useState(focused)
  const contentId = useId()
  return <div className="spaceCard">
    <div className="spaceCardHeader">
      <button type="button" className="spaceCardToggle" aria-expanded={expanded} aria-controls={contentId}
        onClick={() => setExpanded(value => !value)}>
        <ChevronRight className="spaceCardChevron" aria-hidden="true" />
        <span className="spaceCardTitle">
          <strong>{row.target.label}</strong>
          <small className="muted">{row.target.kind === 'user' ? t('spacesKindUser') : t('spacesKindProject')}</small>
          {row.target.steward ? <StatusBadge tone="info">{t('spacesSteward')}</StatusBadge> : null}
        </span>
        <span className="spaceCardSummary muted">
          {inventory === null
            ? (row.desired === null ? t('spacesNoReport') : `${t('spacesBundles', { count: `${row.desired.bundles.length}` })} · ${t('spacesSavedOnly')}`)
            : `${t('spacesBundles', { count: `${inventory.bundles.length}` })} · ${t('spacesEntries', { count: `${inventory.plugins.length}` })}${failed === 0 ? '' : ` · ${t('partsCountFailed', { count: `${failed}` })}`}`}
        </span>
        <span className="spaceSignals">
          {issue && <StatusBadge tone={awaiting || issue === 'pending' ? 'info' : issue === 'runtime' ? 'danger' : 'warning'}>
            {t(paused ? 'protectionPaused' : awaiting ? 'protectionAwaiting' : issues[issue][0])}
          </StatusBadge>}
          {row.live ? <StatusBadge tone="success">{t('spaceRunning')}</StatusBadge> : <StatusBadge>{t(stateLabel)}</StatusBadge>}
          {row.reportedAt === null ? null : <time className="muted spaceCardTime" dateTime={row.reportedAt}>{new Date(row.reportedAt).toLocaleString(adminLanguage(), { dateStyle: 'short', timeStyle: 'short' })}</time>}
        </span>
      </button>
      {!row.target.steward && <Button type="button" variant="ghost" onClick={() => onPick(`${row.target.kind}:${String(row.target.id)}`, row.target.runtimeId)}>
        {t('spacesManage')}
      </Button>}
    </div>
    <div className="spaceCardBody" id={contentId} hidden={!expanded}>
      {expanded && d && <Diagnosis row={row} diagnosis={d} t={t} retry={retry} />}
      {expanded && (inventory === null
        ? (row.desired === null ? <p className="muted">{t('spacesNoReport')}</p> : <SavedComposition desired={row.desired} t={t} />)
        : <>
            {inventory.bundles.length === 0 && inventory.plugins.length === 0 ? <p className="muted">{t('spacesNoBundles')}</p> : null}
            {inventory.bundles.map(bundle => <BundleCard key={bundle.name} bundle={bundle} live={live} resolveText={resolveText} t={t} />)}
            <details className="spaceEntries">
              <summary>{t('spacesRuntimeEntries', { count: `${inventory.plugins.length}` })}</summary>
              <ul className="spaceBundleRows">
                {inventory.plugins.map((entry) => {
                  const entryDisplay = rowText({ moduleName: entry.moduleName, ...(entry.meta === undefined ? {} : { meta: entry.meta }) }, resolveText)
                  return <li key={entry.entryId} className={entry.enabled ? undefined : 'spaceRowDim'}>
                    <span className="spaceRowTitle" title={entry.moduleName}>{entryDisplay.title}</span>
                    <PhaseBadge phase={entry.fiberPhase} t={t} />
                    {entry.enabled ? null : <StatusBadge>{t('partOff')}</StatusBadge>}
                  </li>
                })}
              </ul>
            </details>
          </>)}
    </div>
  </div>
}

/** Whether a space's label, bundle names, titles, or module names contain the filter needle. */
function spaceMatches(row: PluginInventorySpaceRow, needle: string, resolveText: ResolveInventoryText): boolean {
  if (row.target.runtimeId === needle) return true
  const names = [row.target.label]
  for (const bundle of row.inventory?.bundles ?? []) {
    names.push(bundle.name)
    if (bundle.meta?.title !== undefined) {
      const title = resolveText(bundle.meta.title)
      if (title !== undefined) names.push(title)
    }
    for (const rowInfo of bundle.rows) names.push(rowInfo.moduleName)
  }
  for (const plugin of row.inventory?.plugins ?? []) names.push(plugin.moduleName)
  for (const name of row.desired?.bundles ?? []) names.push(name)
  for (const entry of row.desired?.entries ?? []) names.push(entry.id, ...(entry.name === undefined ? [] : [entry.name]))
  return names.some(name => name.toLowerCase().includes(needle))
}

/**
 * The cross-space map: every space with a runtime on this node, the bundles
 * and entries it last reported, and whether the instance is live. The filter
 * matches space labels and plugin names, answering "who installed X" without
 * opening each card. Picking a row binds the target picker below.
 * @param props - localized copy and the exact Runtime selection callback.
 * @returns the inventory for the selected computer.
 */
export function SpacesInventory({ t, onPick }: { readonly t: Translate; readonly onPick: (key: string, runtimeId?: PluginInventorySpaceRow['target']['runtimeId']) => void }) {
  const [rows, setRows] = useState<PluginInventorySpaceRow[] | null>(null)
  const [error, setError] = useState('')
  const [focused, setFocused] = useState(() => new URLSearchParams(location.search).get('runtime'))
  const [filter, setFilter] = useState('')
  const [attention, setAttention] = useState(false)
  // Keep the write outcome across card collapse and filtering until a new inventory replaces it.
  const [submission, setSubmission] = useState<{ row: PluginInventorySpaceRow; status: 'saving' | 'unknown' }>()
  const [reload, setReload] = useState(0)
  const language = adminLanguage()
  useEffect(() => {
    const abort = new AbortController()
    void pluginInventoryList(abort.signal).then((value) => {
      if (!abort.signal.aborted) setRows(value)
    }).catch((cause: unknown) => {
      if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
    })
    return () => { abort.abort() }
  }, [reload])
  const resolveText = useCallback<ResolveInventoryText>(text => resolveLocalized(text, language), [language])
  const needle = filter.trim().toLowerCase()
  const visible = useMemo(
    () => rows?.filter(row => focused ? row.target.runtimeId === focused
      : (!attention || row.diagnosis?.issue) && (!needle || spaceMatches(row, needle, resolveText))) ?? [],
    [rows, focused, attention, needle, resolveText],
  )
  const reloadRows = () => { setRows(null); setSubmission(undefined); setError(''); setReload(value => value + 1) }
  const retryFor = (row: PluginInventorySpaceRow): RetryAction | undefined => {
    const { desired, diagnosis, retry, target: { kind, id, runtimeId, steward } } = row
    if (steward || row.live || !runtimeId || !retry || !desired || diagnosis?.observed !== 'stopped'
      || (diagnosis.protection?.phase !== 'paused' && diagnosis.protection?.phase !== 'editing')) return undefined
    return {
      disabled: submission !== undefined,
      saving: submission?.row === row && submission.status === 'saving',
      submit: async () => {
        if (submission) return
        setSubmission({ row, status: 'saving' })
        try {
          await pluginManagementSaveState({ target: { kind, id, runtimeId }, retry, revision: diagnosis.savedRevision, state: desired })
        } catch {
          // A lost response can follow a committed permission. Never resubmit the same inventory.
          setSubmission({ row, status: 'unknown' })
          return
        }
        reloadRows()
      },
    }
  }
  const refresh = <Button type="button" icon={RefreshCw} disabled={submission?.status === 'saving'} onClick={reloadRows}>{t('refresh')}</Button>
  if (error !== '') return <Section title={t('spacesTitle')} actions={refresh}><ErrorBanner message={error} /></Section>
  if (rows === null) return <Section title={t('spacesTitle')}><p role="status">{t('loading')}</p></Section>
  return <Section title={t('spacesTitle')} actions={refresh}>
    {submission?.status === 'unknown' && <ErrorBanner message={t('protectionRetryError')} />}
    {focused ? <div className="spaceControls">
      <Button type="button" onClick={() => setFocused(null)}>{t('allSpaces')}</Button>
    </div> : <>
      <p className="muted">{t('spacesHint')}</p>
      <div className="spaceControls">
        <input className="input spaceFilter" type="search" value={filter} placeholder={t('spacesFilter')} aria-label={t('spacesFilter')}
          onChange={event => { setFilter(event.target.value) }} />
        <label><input type="checkbox" checked={attention} onChange={event => setAttention(event.target.checked)} />
          {t('spaceAttention')}</label>
      </div>
    </>}
    {visible.length === 0
      ? <p className="muted">{rows.length === 0 ? t('spacesEmpty') : t('spacesFilterEmpty')}</p>
      : <div className="spaceList" role="region" aria-label={t('spacesTitle')}>
          {visible.map(row => <SpaceCard key={`${row.target.kind}:${String(row.target.id)}:${row.target.runtimeId ?? ''}`}
            row={row} resolveText={resolveText} t={t} onPick={onPick} focused={Boolean(focused)} retry={retryFor(row)} />)}
        </div>}
  </Section>
}
