// Settled-node identity prevents stream-delta updates from rerendering this row.
// Mounted on 'conversation.composer.dock' so it sticks with the composer in the
// active conversation scrollport (see ConversationRoot data-conversation-scroll).

import { Fragment, memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Modal, Tooltip, useMediaQuery } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConversationSnapshot, UseProjection } from '@deepseek-ai/dsh-client-runtime/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: merges the sessionStats key into SessionProjectionMap for useProjection.
import type {} from '@deepseek-ai/dsh-session-stats/client'
import type { ComposerBarProps } from '../contract/slots.ts'
import { formatRunDuration, formatTokensPerSecond, formatTurnStepCounts } from './message-chrome.ts'
import { deriveStats } from './window-stats.ts'
import { formatTokens } from '../stats.ts'
import { billedInputTokens, cacheHitPercent } from '../contract/token-format.ts'
import css from './StatsLine.module.css'

export { billedInputTokens, cacheHitPercent, deriveStats }
export type { WindowStats } from './window-stats.ts'

/**
 * Compact token count: 517 / 12.2K / 517K / 1.2M (one decimal under three digits).
 * @param n - token count.
 * @returns display string.
 */
export { contextOccupancy, formatTokens } from '../stats.ts'

/**
 * Compact duration: 45.2s under a minute, 2m42s from there on.
 * @param ms - duration in milliseconds.
 * @returns display string.
 */
export function formatDuration(ms: number): string {
  const s = ms / 1_000
  if (s < 60) return `${Math.round(s * 10) / 10}s`
  const whole = Math.round(s)
  return `${Math.floor(whole / 60)}m${whole % 60}s`
}

/**
 * Approximate context occupancy, using the TUI's integer rounding and upper
 * clamp. The numerator is `projectedTokens` — the provider sample carried
 * forward over the surface's movement since — so compaction shows immediately
 * instead of waiting for the next request to report usage; it falls back to the
 * bare sample only for a log whose projection predates that field. Numerator
 * and capacity remain independent last-wins projection fields, so this is a
 * reference figure rather than an exact measurement of one request (see the
 * token-meter README).
 * @param pressure - the session's context-pressure projection value.
 * @returns occupancy with its numerator and denominator, or null until both values are known.
 */

/** Props: the conversation-snapshot selector plus the projection read seat. */
export interface StatsLineProps {
  useSession: SnapshotSelectorHook<ConversationSnapshot>
  useProjection: UseProjection
  /** The owning dock's locale seat. */
  t: ComposerBarProps['t']
}

export const StatsLine = memo(function StatsLine({ useSession, useProjection, t }: StatsLineProps) {
  const settledNodes = useSession(s => s.chat.legacy.nodes)
  const usage = useProjection('tokenUsage')
  // Every figure rides the durable sessionStats projection, so paging and
  // compaction cannot change any of them; an assembly without the unit falls
  // back to the window-scoped fold wholesale (same field names), paid only
  // while no projection value is served.
  const projected = useProjection('sessionStats')
  const timing = useProjection('turnBoundary')
  const stats = useMemo(() => projected ?? deriveStats(settledNodes), [projected, settledNodes])
  // Pipe-separated groups (figma stats strip); a group with no data drops out whole.
  const groups: string[] = []
  if (stats.steps > 0) {
    groups.push(formatTurnStepCounts(stats.turns, stats.steps, t))
    const durations: string[] = []
    if (stats.llmMs > 0) durations.push(t('stats.llm', { duration: formatDuration(stats.llmMs) }))
    if (stats.toolMs > 0) durations.push(t('stats.toolCall', { duration: formatDuration(stats.toolMs) }))
    if (durations.length > 0) groups.push(durations.join(' · '))
    const speeds: string[] = []
    if (stats.ttftSteps > 0) {
      speeds.push(t('stats.ttftAverage', { duration: formatDuration(stats.ttftMs / stats.ttftSteps) }))
    }
    if (stats.decodeMs > 0) {
      speeds.push(t('stats.tokensPerSecond', {
        throughput: formatTokensPerSecond(stats.decodeTokens / (stats.decodeMs / 1_000)),
      }))
    }
    if (speeds.length > 0) groups.push(speeds.join(' · '))
  }
  if (timing != null && timing.totalMs > 0) {
    groups.push(`${t('stats.dialog.totalTime')} ${formatRunDuration(timing.totalMs, t).map(part => part.text).join('')}`)
  }
  // Context occupancy deliberately lives on the composer's ContextMeter ring,
  // not here — one home per fact.
  // Billing rides the durable projection, so these survive paging and
  // compaction. Gated on actual token activity: a session whose steps all
  // settled without billing (e.g. every request failed) shows its counts
  // without a zero-token group.
  if (usage !== undefined
    && (billedInputTokens(usage) > 0 || usage.outputTokens > 0)) {
    const cacheHit = cacheHitPercent(usage)
    if (cacheHit !== null) groups.push(t('stats.cacheHit', { percent: cacheHit }))
    groups.push(t('stats.tokens', {
      input: formatTokens(billedInputTokens(usage)),
      output: formatTokens(usage.outputTokens),
    }))
  }
  const line = groups.join(' | ')
  // The row elides with ellipsis when overlong; a delayed hover tooltip carries
  // the full line, enabled only while content is actually clipped.
  const rootRef = useRef<HTMLElement | null>(null)
  const attachRoot = useCallback((element: HTMLElement | null): void => {
    rootRef.current = element
  }, [])
  const [truncated, setTruncated] = useState(false)
  const phone = useMediaQuery('(max-width: 767px)')
  const [detailsOpen, setDetailsOpen] = useState(false)
  useLayoutEffect(() => {
    const el = rootRef.current
    if (el === null) return
    const measure = () => { setTruncated(el.scrollWidth > el.clientWidth) }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => { observer.disconnect() }
  }, [line])
  if (groups.length === 0) return null
  const content = groups.map((group, i) => (
    <Fragment key={group}>
      {i > 0 && <><span className={css.sep} aria-hidden>|</span>{' '}</>}
      <span>{group}</span>
    </Fragment>
  ))
  return (
    <>
      <Tooltip label={line} side="top" delayMs={500} disabled={phone || !truncated}>
        {phone
          ? (
            <button
              type="button"
              ref={attachRoot}
              className={`${css.root} ${css.mobileTrigger}`}
              data-stats-line
              aria-label={t('stats.details')}
              title={line}
              onClick={() => { setDetailsOpen(true) }}
            >
              <span className={css.mobileSummary}>{groups[0]}</span>
              {groups.length > 1 && (
                <span className={css.mobileMore}>· {t('stats.details')}</span>
              )}
            </button>
          )
          : (
            <div ref={attachRoot} className={css.root} data-stats-line role="group" aria-label={t('stats.details')} title={line}>
              {content}
            </div>
          )}
      </Tooltip>
      {phone && (
        <Modal
          open={detailsOpen}
          onClose={() => { setDetailsOpen(false) }}
          title={t('stats.details')}
          closeLabel={t('close')}
        >
          <div className={css.detailList} role="group" aria-label={t('stats.details')}>
            {groups.map(group => <p key={group}>{group}</p>)}
          </div>
        </Modal>
      )}
    </>
  )
})
