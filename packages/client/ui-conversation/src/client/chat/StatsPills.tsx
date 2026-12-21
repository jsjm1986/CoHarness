// Session stats under the composer, split into two icon pills: a gauge pill
// (turn/step counts + output speed) opening the time-and-speed dialog, and a
// database pill (total tokens + cache hit) opening the token-usage dialog.
// Settled-node identity prevents stream-delta updates from rerendering the row.
// Mounted on 'conversation.composer.dock' so it sticks with the composer in the
// active conversation scrollport (see ConversationRoot data-conversation-scroll).

import { memo, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { IconDatabaseOutline16, IconGaugeOutline16 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConversationSnapshot, ObservableSnapshot, UseProjection } from '@deepseek-ai/dsh-client-runtime/client'
import type { InjectFace, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { PerformanceUsageMode } from '../../submission-settings.ts'
// Type-only: merges the sessionStats key into SessionProjectionMap for useProjection.
import type {} from '@deepseek-ai/dsh-session-stats/client'
import type { TokenUsageProjection } from '@deepseek-ai/dsh-token-meter/client'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import stripCss from '../contract/ComposerStatsStrip.module.css'
import type { TurnTiming } from '@deepseek-ai/dsh-agent/types'
import { TurnClock } from './TurnClock.tsx'
import { formatRunDuration, formatTokensPerSecond, formatTurnStepCounts } from './message-chrome.ts'
import { deriveStats, type WindowStats } from './window-stats.ts'
import { billedInputTokens, cacheHitPercent, formatExactTokens, formatTokens } from '../contract/token-format.ts'
import { MEASURE_STYLE, useStatDialog } from './stat-dialog.ts'
import css from './StatsPills.module.css'
import dialogCss from './stat-dialog.module.css'

export { billedInputTokens, cacheHitPercent }

/**
 * Compact duration: 45.2s under a minute, 2m42s from there on.
 * @param ms - duration in milliseconds.
 * @returns display string.
 */
export function formatDuration(ms: number, t: ChatViewSlotProps['t']): string {
  const s = ms / 1_000
  if (s < 60) return t('duration.compactSeconds', { seconds: Math.round(s * 10) / 10 })
  const whole = Math.round(s)
  return t('duration.compactMinutes', {
    minutes: Math.floor(whole / 60),
    seconds: whole % 60,
  })
}


/** Registration-side inject face carrying the live performance detail preference. */
export interface StatsPillsInjected {
  hooks: {
    /** Persisted statistics detail bound as usePerformanceUsage. */
    performanceUsage: ObservableSnapshot<PerformanceUsageMode>
  }
}

/** Props: the conversation-snapshot selector plus the projection read seat. */
export interface StatsPillsProps extends InjectFace<StatsPillsInjected> {
  useSession: SnapshotSelectorHook<ConversationSnapshot>
  useProjection: UseProjection
  /** The owning dock's locale seat. */
  t: ChatViewSlotProps['t']
}

function exactCount(value: number, t: ChatViewSlotProps['t']): string {
  return t('message.turnUsage.count', { count: formatExactTokens(value, t) })
}

/** External open state one pill's dialog reads and writes (the row's exclusive slot). */
type PillDialog = Pick<ReturnType<typeof useStatDialog>, 'open' | 'setOpen'>

function TimePill({ stats, t, dialog, timing, clock, compact }: {
  stats: WindowStats
  timing: TurnTiming | null | undefined
  clock: ConversationSnapshot['hostClock']
  compact: boolean
  t: ChatViewSlotProps['t']
  dialog: PillDialog
}) {
  const { open, setOpen, rootRef, panelRef, pos } = useStatDialog(dialog)
  const counts = stats.steps === 0 ? t('stats.details') : formatTurnStepCounts(stats.turns, stats.steps, t)
  const tps = stats.decodeMs > 0
    ? t('message.tokensPerSecond', {
      tps: formatTokensPerSecond(stats.decodeTokens / (stats.decodeMs / 1_000)),
    })
    : null
  const summary = compact ? tps ?? t('stats.details') : counts
  const label = (
    <span className={css.label}>
      {summary}
      {!compact && tps !== null && (
        <span className={css.detail}>
          <span className={css.sep} aria-hidden>·</span>
          {tps}
        </span>
      )}
    </span>
  )
  // A window without one timed figure has no dialog rows to show, so the pill
  // stays a plain reading instead of a button opening an empty dialog.
  if (timing == null && (compact || (stats.llmMs <= 0 && stats.toolMs <= 0 && stats.ttftSteps <= 0 && stats.decodeMs <= 0))) {
    return (
      <span className={css.anchor}>
        <span className={css.pill}>
          <IconGaugeOutline16 />
          {label}
        </span>
      </span>
    )
  }
  return (
    <span ref={rootRef} className={css.anchor}>
      <button
        type="button"
        className={css.pill}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={compact || tps === null ? summary : `${counts} · ${tps}`}
        onClick={() => { setOpen(!open) }}
      >
        <IconGaugeOutline16 />
        {label}
      </button>
      {open && createPortal(
        <div
          ref={panelRef}
          className={dialogCss.panel}
          role="dialog"
          aria-label={t('stats.dialog.title')}
          style={pos ?? MEASURE_STYLE}
        >
          <div className={dialogCss.title}>
            <span className={dialogCss.titleLabel}>
              <IconGaugeOutline16 />
              {t('stats.dialog.title')}
            </span>
          </div>
          <div className={dialogCss.titleRule} aria-hidden />
          <dl className={dialogCss.details} data-session-stats-details>
            {timing != null && (
              <>
                <dt>{t('stats.dialog.totalTime')}</dt>
                <dd>{timing.endedAt === undefined && clock !== undefined
                  ? <TurnClock key={timing.startSeq} clock={clock} startTime={timing.startedAt} totalMs={timing.totalMs} t={t} />
                  : formatRunDuration(timing.totalMs, t).map(part => part.text).join('')}</dd>
              </>
            )}
            {stats.llmMs > 0 && (
              <>
                <dt>{t('stats.dialog.llmTime')}</dt>
                <dd>{formatDuration(stats.llmMs, t)}</dd>
              </>
            )}
            {stats.toolMs > 0 && (
              <>
                <dt>{t('stats.dialog.toolTime')}</dt>
                <dd>{formatDuration(stats.toolMs, t)}</dd>
              </>
            )}
            {stats.ttftSteps > 0 && (
              <>
                <dt>{t('stats.dialog.ttft')}</dt>
                <dd>{formatDuration(stats.ttftMs / stats.ttftSteps, t)}</dd>
              </>
            )}
            {stats.decodeMs > 0 && (
              <>
                <dt>{t('stats.dialog.speed')}</dt>
                <dd>{t('message.tokensPerSecond', {
                  tps: formatTokensPerSecond(stats.decodeTokens / (stats.decodeMs / 1_000)),
                })}</dd>
              </>
            )}
          </dl>
        </div>,
        document.body,
      )}
    </span>
  )
}

function UsagePill({ usage, t, dialog }: {
  usage: TokenUsageProjection
  t: ChatViewSlotProps['t']
  dialog: PillDialog
}) {
  const { open, setOpen, rootRef, panelRef, pos } = useStatDialog(dialog)
  // Same aggregate as the Turn pill's totalTokens: every prompt-side billing bucket plus output.
  const total = billedInputTokens(usage) + usage.outputTokens
  const totalText = t('message.turnUsage.count', { count: formatTokens(total, t) })
  const cacheHit = cacheHitPercent(usage)
  const cacheHitText = cacheHit !== null ? t('stats.cacheHit', { percent: cacheHit }) : null
  return (
    <span ref={rootRef} className={css.anchor}>
      <button
        type="button"
        className={css.pill}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={cacheHitText === null ? totalText : `${totalText} · ${cacheHitText}`}
        onClick={() => { setOpen(!open) }}
      >
        <IconDatabaseOutline16 />
        <span className={css.label}>
          {totalText}
          {cacheHitText !== null && (
            <span className={css.detail}>
              <span className={css.sep} aria-hidden>·</span>
              {cacheHitText}
            </span>
          )}
        </span>
      </button>
      {open && createPortal(
        <div
          ref={panelRef}
          className={dialogCss.panel}
          role="dialog"
          aria-label={t('stats.dialog.usageTitle')}
          style={pos ?? MEASURE_STYLE}
        >
          <div className={dialogCss.title}>
            <span className={dialogCss.titleLabel}>
              <IconDatabaseOutline16 />
              {t('stats.dialog.usageTitle')}
            </span>
            <span className={dialogCss.titleValue}>{exactCount(total, t)}</span>
          </div>
          <div className={dialogCss.titleRule} aria-hidden />
          {/* jscpd:ignore-start -- the session-total bucket rows deliberately mirror
              TurnUsagePanel's per-turn dl: same skin, different data contract (the
              buckets are always present here; per-turn fields are optional). A
              session that never wrote cache drops the row, as the per-turn panel
              drops its absent fields. */}
          <dl className={dialogCss.details} data-session-stats-usage>
            {cacheHit !== null && (
              <>
                <dt>{t('message.turnUsage.cacheHit')}</dt>
                <dd>{`${cacheHit}%`}</dd>
              </>
            )}
            <dt>{t('message.turnUsage.input')}</dt>
            <dd>{exactCount(usage.uncachedInputTokens, t)}</dd>
            <dt>{t('message.turnUsage.cacheRead')}</dt>
            <dd>{exactCount(usage.cacheReadTokens, t)}</dd>
            {usage.cacheWriteTokens !== 0 && (
              <>
                <dt>{t('message.turnUsage.cacheWrite')}</dt>
                <dd>{exactCount(usage.cacheWriteTokens, t)}</dd>
              </>
            )}
            <dt>{t('message.turnUsage.output')}</dt>
            <dd>{exactCount(usage.outputTokens, t)}</dd>
          </dl>
          {/* jscpd:ignore-end */}
        </div>,
        document.body,
      )}
    </span>
  )
}

export const StatsPills = memo(function StatsPills({ useSession, useProjection, usePerformanceUsage, t }: StatsPillsProps) {
  const mode = usePerformanceUsage(value => value)
  const settledNodes = useSession(s => s.chat.legacy.nodes)
  const usage = useProjection('tokenUsage')
  const timing = useProjection('turnBoundary')
  const running = useSession(s => s.running)
  const clock = useSession(s => s.hostClock)
  // One exclusive slot for both dialogs: opening either pill closes the other.
  const [openPill, setOpenPill] = useState<'time' | 'usage' | null>(null)
  // Every figure rides the durable sessionStats projection, so paging and
  // compaction cannot change any of them; an assembly without the unit falls
  // back to the window-scoped fold wholesale (same field names), paid only
  // while no projection value is served.
  const projected = useProjection('sessionStats')
  const stats = useMemo(() => projected ?? deriveStats(settledNodes), [projected, settledNodes])
  // Gated on actual token activity: a session whose steps all settled without
  // billing (e.g. every request failed) shows its counts without a usage pill.
  const hasTokens = usage !== undefined
    && (billedInputTokens(usage) > 0 || usage.outputTokens > 0)
  const compact = mode === 'compact'
  const cacheHit = hasTokens ? cacheHitPercent(usage) : null
  // The first live turn already has its clock above the composer. Don't add a row of zero counts.
  const hasCompletedTime = timing != null && (timing.endedAt !== undefined || timing.totalMs > 0)
  const showTime = hasCompletedTime || (compact ? stats.decodeMs > 0 : stats.steps > 0)
  const showUsage = compact ? cacheHit !== null : hasTokens
  if (!showTime && !showUsage) return null
  return (
    <div className={stripCss.strip} data-composer-stats role="group" aria-label={t('stats.details')}>
      {showTime && (
        <TimePill
          stats={stats}
          t={t}
          timing={timing}
          clock={running ? clock : undefined}
          compact={compact}
          dialog={{
            open: openPill === 'time',
            setOpen: (open) => { setOpenPill(open ? 'time' : null) },
          }}
        />
      )}
      {compact && cacheHit !== null && (
        <span className={css.pill}><IconDatabaseOutline16 />{t('stats.cacheHit', { percent: cacheHit })}</span>
      )}
      {!compact && hasTokens && (
        <UsagePill
          usage={usage}
          t={t}
          dialog={{
            open: openPill === 'usage',
            setOpen: (open) => { setOpenPill(open ? 'usage' : null) },
          }}
        />
      )}
    </div>
  )
})
