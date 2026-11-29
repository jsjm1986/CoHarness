/**
 * Bounded pure-data LRU cache of recent Session tail pages.
 *
 * Scopes and Cordis fibers still dispose immediately when a Session leaves the
 * stage; retaining only the bounded tail window lets re-opening a recently
 * viewed Session paint synchronously without blocking on a cold `session.history`
 * RPC while keeping off-stage memory strictly capped.
 */
import type {
  HistoryEntry, HistoryOmittedSpan, SessionId, ToolEventView,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { HistoryDetailState, HistoryNavigationSnapshot } from './conversation.ts'
import type { ProjectionsBaseline } from './projection-store.ts'

/** Maximum number of recently visited or prefetched Session tails retained per Runtime. */
export const MAX_WARM_TAIL_ENTRIES = 12

/** Maximum number of durable events retained in a single cached tail entry. */
export const MAX_WARM_TAIL_EVENTS = 600

/** Compact bounded tail snapshot for instant Session re-entry. */
export interface WarmTailSnapshot {
  entries: HistoryEntry[]
  readonly hasMore: boolean
  readonly omittedSpans: readonly HistoryOmittedSpan[]
  readonly projections?: ProjectionsBaseline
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

/**
 * Bounded LRU cache of off-stage Session tail windows, maintained against live
 * mux frames and connection/account lifecycle transitions.
 */
export class WarmTailCache {
  private readonly entries = new Map<SessionId, WarmTailSnapshot>()
  private readonly maxEntries: number

  /**
   * @param maxEntries - maximum retained Session tails before LRU eviction.
   */
  constructor(maxEntries = MAX_WARM_TAIL_ENTRIES) {
    this.maxEntries = maxEntries
  }

  /** Enumerate cached Session IDs for reconciliation against the owning Host list.
   * @returns IDs in eviction order.
   */
  ids(): IterableIterator<SessionId> { return this.entries.keys() }

  /** Number of currently cached Session tails. */
  get size(): number {
    return this.entries.size
  }

  /**
   * Peek a cached tail without removing or refreshing its LRU order.
   * @param sessionId - Session identity.
   * @returns cached tail snapshot, when present.
   */
  peek(sessionId: SessionId): WarmTailSnapshot | undefined {
    return this.entries.get(sessionId)
  }

  /**
   * Store or refresh one Session's bounded tail snapshot, evicting the least
   * recently used entry once capacity is exceeded.
   * @param sessionId - Session identity.
   * @param snapshot - bounded tail snapshot.
   */
  set(sessionId: SessionId, snapshot: WarmTailSnapshot): void {
    if (snapshot.entries.length > MAX_WARM_TAIL_EVENTS) {
      this.entries.delete(sessionId)
      return
    }
    this.entries.delete(sessionId)
    this.entries.set(sessionId, snapshot)
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  /**
   * Take and remove a cached tail on Session open so the resident Session owns
   * live updates until its scope leaves the stage again.
   * @param sessionId - Session identity.
   * @returns cached tail snapshot, when present.
   */
  take(sessionId: SessionId): WarmTailSnapshot | undefined {
    const entry = this.entries.get(sessionId)
    if (entry !== undefined) this.entries.delete(sessionId)
    return entry
  }

  /**
   * Remove one Session's cached tail (e.g. after permanent removal).
   * @param sessionId - Session identity.
   */
  delete(sessionId: SessionId): void {
    this.entries.delete(sessionId)
  }

  /** Drop every cached tail (e.g. on account invalidation, runtime switch, or disposal). */
  clear(): void {
    this.entries.clear()
  }

  /**
   * Maintain a cached off-stage tail when a live `session/event` arrives.
   * Consecutive events append cleanly while within the event bound; gaps or
   * overflow mark the entry stale for background SWR catch-up on reopen.
   * @param sessionId - Session identity.
   * @param event - durable live session event.
   * @param view - optional tool view annotation.
   */
  applyMuxEvent(sessionId: SessionId, event: SessionEvent, view?: ToolEventView): void {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return
    const nextExpected = entry.tailSeq === null ? 0 : entry.tailSeq + 1
    if (event.seq < nextExpected) return
    // A completed step changes which attempts belong in its conversation page.
    if (entry.historyDetail === 'conversation' && (event.type === 'assistant/attempt' ||
      event.type === 'assistant/message' && entry.entries.some(row => row.event.type === 'assistant/attempt'))) {
      this.entries.delete(sessionId)
      return
    }
    if (!entry.stale && event.seq === nextExpected && entry.entries.length < MAX_WARM_TAIL_EVENTS) {
      entry.entries.push(view === undefined ? { event } : { event, view })
      entry.tailSeq = event.seq
      delete entry.historyNavigation
      return
    }
    entry.stale = true
    delete entry.historyNavigation
  }

  /**
   * Reconcile a cached off-stage tail against a fresh `session/subscribed`
   * watermark: a host truncation evicts the entry, while a higher watermark
   * marks it stale for background SWR catch-up on reopen.
   * @param sessionId - Session identity.
   * @param lastSeq - durable log cursor from the host.
   */
  onSubscribed(sessionId: SessionId, lastSeq: number): void {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return
    if (entry.tailSeq !== null && lastSeq < entry.tailSeq) {
      this.entries.delete(sessionId)
      return
    }
    if (lastSeq > (entry.tailSeq ?? -1)) {
      entry.stale = true
      delete entry.historyNavigation
    }
  }

  /**
   * Mark a cached Session stale (e.g. when live assistant stream frames arrive off-stage).
   * @param sessionId - Session identity.
   */
  markStale(sessionId: SessionId): void {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return
    entry.stale = true
    delete entry.historyNavigation
  }

  /** Mark every retained tail stale after a transport disconnect so re-entry runs SWR catch-up. */
  markAllStale(): void {
    for (const entry of this.entries.values()) {
      entry.stale = true
      delete entry.historyNavigation
    }
  }
}
