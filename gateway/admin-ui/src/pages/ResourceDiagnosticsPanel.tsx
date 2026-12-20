/** One request at a time for the computer summary or one generation's operation list. */
import { ArrowLeft, ChevronRight, Copy, RefreshCw, RotateCw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  ResourceDiagnosticsCursor, ResourceDiagnosticsPage, ResourceOwnerSummary, ResourceReservation,
} from '../../../src/resource-diagnostics.ts'
import type { ReviewedRuntime } from '../../../src/runtime-catalog.ts'
import { AdminRequestError, operateRuntime, type RuntimeNodeId } from '../api.ts'
import { Button, ConfirmDialog, EmptyState, ErrorBanner, LoadingState, StatusBadge } from '../components/ui.tsx'
import { adminLanguage, translateCopy, type CopyTranslate } from '../language.ts'
import { getResourceDiagnostics } from '../resource-diagnostics-api.ts'
import { formatDuration, formatMs } from './diagnostic-format.ts'
import { en, zh } from './resource-diagnostics.copy.ts'
import './resource-diagnostics.css'

type Translate = CopyTranslate<keyof typeof zh>
interface Query {
  cursor?: ResourceDiagnosticsCursor
  runtime?: ReviewedRuntime
  returnCursor?: ResourceDiagnosticsCursor
}
interface RestartReview { runtime: ReviewedRuntime; owner: string }

function elapsed(ms: number | null, t: Translate) {
  return ms === null ? t('unknown') : ms < 1000 ? formatMs(ms) : formatDuration(ms)
}

function diagnosticText(page: ResourceDiagnosticsPage, runtime?: ReviewedRuntime) {
  const { nodeId, credits, reason, sample, limits, totals, rejected, rejections } = page
  // Exclude names, Session and operation IDs, and pagination credentials from shareable diagnostics.
  return JSON.stringify({
    nodeId, credits, reason, sample, limits, totals, rejected, rejections, runtime,
    owners: page.owners.map(({ name, ownerId, ...usage }) => usage),
    reservations: page.reservations.map(({ sessionId, operationId, ...usage }) => usage),
  }, null, 2)
}

function CopyButton({ t, label, value }: { t: Translate; label: string; value(): string }) {
  const [result, setResult] = useState<string>()
  const copy = async () => {
    const text = value()
    try {
      await navigator.clipboard.writeText(text)
      setResult('')
    } catch {
      // Clipboard access may be missing on HTTP or denied by the browser.
      setResult(text)
    }
  }
  return <>
    <Button icon={Copy} onClick={() => void copy()}>{label}</Button>
    {result !== undefined && (result === '' ? <span role="status">{t('copied')}</span> :
      <label className="resourceManualCopy">{t('copyManually')}
        <textarea readOnly value={result} onFocus={event => event.currentTarget.select()} />
      </label>)}
  </>
}

const reasons = ['nested-capacity', 'queue-full', 'user-queue-full', 'project-queue-full', 'queue-bytes'] as const
const advice = {
  memory: 'pressureHelp', cpu: 'pressureHelp', 'event-loop': 'pressureHelp',
  stale: 'staleHelp', exhausted: 'exhaustedHelp', unavailable: 'unavailableHelp',
} as const
const pct = (value: number) => `${(value * 100).toFixed(1)}%`

function Overview({ page, t }: { page: ResourceDiagnosticsPage; t: Translate }) {
  const { totals, reason, sample, limits, rejected, rejections } = page
  const unclassified = rejected - reasons.reduce((sum, key) => sum + (rejections[key] ?? 0), 0)
  return <>
    <div className="metricGrid" role="group" aria-label={t('pressure')}>
      <div className={reason ? 'metric metric-warning' : 'metric'}>
        <span>{t('credits')}</span><strong>{page.credits}</strong>
        <span className="metricSub">{t(reason === 'stale' && !sample ? 'noSample' : reason ?? 'ready')}</span>
      </div>
      <div className="metric">
        <span>{t('cpuUse')}</span><strong>{sample ? pct(sample.cpu) : '—'}</strong>
        <span className="metricSub">{t('target', { value: pct(limits.cpuTarget) })}</span>
      </div>
      <div className="metric">
        <span>{t('eventLoop')}</span><strong>{formatMs(sample?.eventLoopMs)}</strong>
        <span className="metricSub">{t('target', { value: formatMs(limits.eventLoopTargetMs) })}</span>
      </div>
      <div className="metric">
        {sample?.memoryAvailableRatio === undefined
          ? <><span>{t('memoryPressure')}</span><strong>{sample ? t(sample.memory) : '—'}</strong></>
          : <><span>{t('memoryAvailable')}</span><strong>{pct(sample.memoryAvailableRatio)}</strong>
            <span className="metricSub">{t('reserve', { value: pct(limits.linuxMemoryReserveRatio) })} · {t(sample.memory)}</span></>}
      </div>
    </div>
    <div className="statusRow sectionMeta">
      {sample ? <span>{t('sampleAge', { age: elapsed(sample.ageMs, t), stale: elapsed(limits.staleMs, t) })}</span>
        : reason !== 'stale' && <span>{t('noSample')}</span>}
      <span>{t('waitLimit', { limit: elapsed(limits.maxWaitMs, t) })}</span>
      {reason && <span>{t(advice[reason])}</span>}
    </div>
    <div className="statusRow">
      <StatusBadge>{t('queued')} {totals.queued}</StatusBadge>
      <StatusBadge tone="info">{t('active')} {totals.active}</StatusBadge>
      <StatusBadge tone={totals.uncertain ? 'warning' : 'neutral'}>{t('uncertain')} {totals.uncertain}</StatusBadge>
    </div>
    <div className="statusRow">
      <strong>{t('rejected', { count: String(rejected) })}</strong>
      {reasons.map(key => rejections[key] ? <span key={key}>{t(key)} {rejections[key]}</span> : null)}
      {unclassified > 0 && <span>{t('unclassified')} {unclassified}</span>}
    </div>
  </>
}

function Owner({ owner, nodeId, threshold, t, inspect, review }: {
  owner: ResourceOwnerSummary; nodeId: RuntimeNodeId; threshold: number; t: Translate
  inspect(runtime: ReviewedRuntime): void; review(target: RestartReview): void
}) {
  const { kind, ownerId, name, generation, runtimeId } = owner
  const runtime = runtimeId && kind !== 'gateway' && generation > 0 ? { id: runtimeId, node: { id: nodeId }, generation } : null
  const title = kind === 'gateway' ? t(kind) : `${t(kind)} ${name || '#' + String(ownerId)}`
  const ages = { queued: owner.oldestQueuedMs, active: owner.oldestActiveMs, uncertain: owner.oldestUncertainMs }
  return <li className="resourceEntry">
    <div className="resourceIdentity">
      <strong>{title} · {t('generation', { generation: String(generation) })}</strong>
      {runtimeId && <code className="pathText">{runtimeId}</code>}
      {owner.oldestUncertainMs !== null && owner.oldestUncertainMs >= threshold &&
        <StatusBadge tone="warning">{t('needsReview')}</StatusBadge>}
    </div>
    <dl className="resourceAges">
      {(['queued', 'active', 'uncertain'] as const).map(key => (
        <div key={key}><dt>{t(key)}</dt><dd><strong>{owner[key]}</strong>
          {owner[key] > 0 && <span>{ages[key] === null ? t('unknown') : t('longest', { duration: elapsed(ages[key], t) })}</span>}
        </dd></div>
      ))}
    </dl>
    <div className="statusRow">
      {runtime && <Button onClick={() => inspect(runtime)}>{t('details')}</Button>}
      {runtime && owner.restartable
        ? <Button icon={RotateCw} onClick={() => review({ runtime, owner: title })}>{t('restart')}</Button>
        : <span className="sectionMeta">{t('cannotRestart')}</span>}
    </div>
  </li>
}

function Reservation({ item, threshold, t }: { item: ResourceReservation; threshold: number; t: Translate }) {
  const { kind, state, sequence, operationId, sessionId, ageMs, uncertainMs } = item
  return <li className="resourceEntry">
    <div className="resourceIdentity">
      <strong>#{sequence} · {t(kind)}</strong>
      <div className="statusRow">
        <StatusBadge tone={state === 'uncertain' ? 'warning' : 'info'}>{t(state)}</StatusBadge>
        <span>{t('age', { duration: elapsed(ageMs, t) })}</span>
      </div>
      {state === 'uncertain' && <span>{uncertainMs === null ? t('unknown') : t('uncertainFor', { duration: elapsed(uncertainMs, t) })}</span>}
      {uncertainMs !== null && uncertainMs >= threshold && <StatusBadge tone="warning">{t('needsReview')}</StatusBadge>}
    </div>
    <div className="resourceIdentity">
      <span>{t('session')} <code className="pathText">{sessionId ?? '—'}</code></span>
      <span>{t('operation')} <code className="pathText">{operationId ?? '—'}</code></span>
    </div>
    {operationId && <div className="statusRow"><CopyButton t={t} label={t('copyOperation')} value={() => operationId} /></div>}
  </li>
}

function failure(t: Translate, cause: unknown, restart = false) {
  if (cause instanceof AdminRequestError) {
    if (cause.status === 401 || cause.status === 403) return t('denied')
    if (cause.code === 'resource-diagnostics-invalid') return t('invalid')
    if (cause.code === 'runtime-catalog/not-found') return t('gone')
    if (!restart && (cause.code === 'runtime-catalog/unavailable' || cause.status === 404)) return t('diagnosticsUnavailable')
    if (restart && cause.code === 'steward-reserved') return t('reserved')
    if (restart && cause.status === 409) return t('conflict')
  }
  return t(restart ? 'restartFailed' : 'readFailed', { detail: cause instanceof Error ? cause.message : '' })
}

/**
 * @param props - selected node and the surrounding section's navigation lock for an unsettled restart.
 * @returns current resource readings, a bounded list and generation-checked restart confirmation.
 */
export default function ResourceDiagnosticsPanel({ nodeId, pending, setPending }: {
  nodeId: RuntimeNodeId; pending: boolean; setPending(value: boolean): void
}) {
  const t = useMemo(() => translateCopy(adminLanguage(), { zh, en }), [])
  const [query, setQuery] = useState<Query>({})
  const [page, setPage] = useState<ResourceDiagnosticsPage>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [review, setReview] = useState<RestartReview>()
  const panel = useRef<HTMLDivElement>(null)
  const { runtime, cursor, returnCursor } = query
  const loading = page === undefined && !error
  useEffect(() => {
    const controller = new AbortController()
    void getResourceDiagnostics(nodeId, query, controller.signal).then(result => {
      if (!controller.signal.aborted) setPage(result)
    }, cause => {
      if (!controller.signal.aborted) setError(failure(t, cause))
    })
    return () => controller.abort()
  }, [nodeId, query, t])

  const read = (next: Query, message = '') => {
    setPage(undefined)
    setError('')
    setNotice(message)
    setQuery(next)
    panel.current?.focus()
  }

  const restart = async () => {
    if (!review || pending) return
    setPending(true)
    try {
      await operateRuntime(review.runtime, 'restart')
      read({ cursor }, t('restarted'))
    } catch (cause) {
      // After an ambiguous write, require a fresh read and a new confirmation before retrying.
      setPage(undefined)
      setNotice('')
      setError(failure(t, cause, true))
    } finally {
      setPending(false)
      setReview(undefined)
    }
  }

  return <div className="resourceDiagnostics sectionBody deploymentStatus" ref={panel} tabIndex={-1}>
    <div className="statusRow">
      {runtime && <Button icon={ArrowLeft} disabled={pending} onClick={() => read({ cursor: returnCursor })}>{t('back')}</Button>}
      <Button icon={RefreshCw} loading={loading} disabled={pending} onClick={() => read({ ...query })}>{t('refresh')}</Button>
      {page && <CopyButton t={t} label={t('copyReport')} value={() => diagnosticText(page, runtime)} />}
      <span className="sectionMeta">{t('refreshHint')}</span>
    </div>
    {notice && <span role="status">{notice}</span>}
    {loading && <LoadingState label={t('loading')} />}
    <ErrorBanner message={error} />
    {page && <>
      <div className="statusRow">
        <strong>{page.nodeName}</strong>
        <code className="pathText">{nodeId}</code>
      </div>
      {!runtime && <Overview page={page} t={t} />}
      <h3>{runtime
        ? <>Runtime <code className="pathText">{runtime.id}</code> · {t('generation', { generation: String(runtime.generation) })}</>
        : t('owners')}</h3>
      {page.totals.uncertain > 0 && <div className="inlineNotice">
        {t('uncertainHint', { limit: elapsed(page.limits.uncertainWarningMs, t) })}
      </div>}
      {runtime ? page.reservations.length === 0 ? <EmptyState title={t('noItems')} /> :
        <ul>{page.reservations.map(item => <Reservation key={item.sequence} item={item}
          threshold={page.limits.uncertainWarningMs} t={t} />)}</ul>
        : page.owners.length === 0 ? <EmptyState title={t('noOwners')} /> :
          <ul>{page.owners.map(owner => <Owner key={`${owner.kind}:${owner.ownerId}:${owner.runtimeId}:${owner.generation}`}
            owner={owner} nodeId={nodeId} threshold={page.limits.uncertainWarningMs} t={t}
            inspect={target => read({ runtime: target, returnCursor: cursor })} review={setReview} />)}</ul>}
    </>}
    {(cursor || page?.nextCursor) && <div className="statusRow">
      {cursor && <Button disabled={pending} onClick={() => read({ runtime, returnCursor })}>{t('first')}</Button>}
      {page?.nextCursor && <Button icon={ChevronRight} disabled={pending}
        onClick={() => read({ ...query, cursor: page.nextCursor! })}>{t('next')}</Button>}
    </div>}
    <ConfirmDialog open={review !== undefined} title={t('restartTitle')} description={t('restartRisk')}
      status={review && page ? t('restartTarget', {
        name: page.nodeName, node: review.runtime.node.id, owner: review.owner,
        id: review.runtime.id, generation: String(review.runtime.generation),
      }) : ''}
      pending={pending} confirmLabel={t('restartConfirm')}
      onClose={() => { if (!pending) setReview(undefined) }} onConfirm={() => void restart()} />
  </div>
}
