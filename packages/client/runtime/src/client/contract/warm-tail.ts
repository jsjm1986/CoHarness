/** Shared bounded warm-tail snapshot types and sequence helper used by sessions and local hydration. */
import type { HistoryEntry, HistoryOmittedSpan } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionProjectionsBlock } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { HistoryDetailState, HistoryNavigationSnapshot } from '../sessions/conversation.ts'

/** Maximum number of durable events retained in a single cached tail entry. */
export const MAX_WARM_TAIL_EVENTS = 600

/** Compact bounded tail snapshot for instant Session re-entry. */
export interface WarmTailSnapshot {
  entries: HistoryEntry[]
  readonly hasMore: boolean
  readonly omittedSpans: readonly HistoryOmittedSpan[]
  readonly projections?: SessionProjectionsBlock
  /** Live re-entry metadata stays in the in-memory LRU and never enters a persisted tail. */
  readonly liveHistory?: {
    readonly pages: number
    readonly bytes: number
    /** First sequence of the original tail when older pages are kept in memory. */
    readonly initialBase?: number
    readonly context?: SessionProjectionsBlock['historyContext']
  }
  readonly historyDetail: HistoryDetailState
  readonly executionRestriction?: 'recovery-read-only'
  historyNavigation?: HistoryNavigationSnapshot
  /** Highest durable seq covered by `entries` or `omittedSpans`, or null when empty. */
  tailSeq: number | null
  /** True when off-stage gaps, disconnects, or live stream frames require background SWR catch-up. */
  stale: boolean
}

/**
 * Compute the highest durable sequence covered by entries and omitted spans.
 * @param entries - ordered tail entries.
 * @param omittedSpans - omitted durable ranges.
 * @returns highest durable sequence, or null when both collections are empty.
 */
export function warmTailLastSeq(
  entries: readonly HistoryEntry[],
  omittedSpans: readonly HistoryOmittedSpan[],
): number | null {
  let max: number | null = null
  for (const entry of entries) {
    if (max === null || entry.event.seq > max) max = entry.event.seq
  }
  for (const span of omittedSpans) {
    if (max === null || span.endSeq > max) max = span.endSeq
  }
  return max
}
