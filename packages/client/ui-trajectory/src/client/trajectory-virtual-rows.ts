/** Pure projection from trajectory records to measurable virtual ledger rows. */

import type { TrajectoryCellProps } from './trajectory-record.ts'
import { trajectoryRecordId } from './trajectory-record.ts'

/** Fixed row heights used by the desktop and compact presenters. */
export interface TrajectoryVirtualRowMetrics {
  contentHeight: number
  collapsedSummaryHeight: number
  /** Null when requests without content have their own full-height rows. */
  terminalBoundaryHeight: number | null
}

/** Fixed dimensions for the desktop trajectory table's virtual rows. */
export const DESKTOP_TRAJECTORY_ROW_METRICS: TrajectoryVirtualRowMetrics = {
  contentHeight: 30,
  collapsedSummaryHeight: 20,
  terminalBoundaryHeight: 9,
}

/** Fixed dimensions for the compact trajectory feed's virtual rows. */
export const MOBILE_TRAJECTORY_ROW_METRICS: TrajectoryVirtualRowMetrics = {
  contentHeight: 56,
  collapsedSummaryHeight: 40,
  terminalBoundaryHeight: null,
}

/** Minimal record shape required by the trajectory virtual-row projection. */
export interface VirtualizableTrajectoryRecord {
  cell: TrajectoryCellProps
  collapsedSummaryKind?: 'turn' | 'assistant'
}

/** One logical record retained inside a measurable virtual row. */
export interface TrajectoryVirtualRowEntry<T extends VirtualizableTrajectoryRecord> {
  logicalIndex: number
  record: T
}

/** One virtualizer item, which may carry zero-height request boundaries. */
export interface TrajectoryVirtualRow<T extends VirtualizableTrajectoryRecord> {
  entries: readonly TrajectoryVirtualRowEntry<T>[]
  height: number
  key: string
}

/**
 * Derive the DOM-safe row identity shared by React, the virtualizer, and
 * browser scroll contracts.
 * @param record - Display record whose identity is required.
 * @returns Stable record identity with a suffix for synthetic fold summaries.
 */
export function trajectoryVirtualRecordKey(
  record: VirtualizableTrajectoryRecord,
): string {
  const identity = encodeURIComponent(trajectoryRecordId(record.cell))
  return record.collapsedSummaryKind === undefined
    ? identity
    : `${identity}\u0000summary\u0000${record.collapsedSummaryKind}`
}

/**
 * Compact feeds show standalone requests. Desktop tables attach request
 * separators to the next content row so the virtualizer
 * never owns a zero-height item. A terminal separator retains its CSS-owned
 * lower-marker clearance as a standalone item.
 * @param records - Final search/fold projection in ledger order.
 * @param metrics - Fixed heights for the presenter that consumes the rows.
 * @returns Measurable virtual rows with original logical positions retained.
 */
export function groupTrajectoryVirtualRows<T extends VirtualizableTrajectoryRecord>(
  records: readonly T[],
  metrics: TrajectoryVirtualRowMetrics = DESKTOP_TRAJECTORY_ROW_METRICS,
): readonly TrajectoryVirtualRow<T>[] {
  const rows: TrajectoryVirtualRow<T>[] = []
  let pending: TrajectoryVirtualRowEntry<T>[] = []

  for (const [logicalIndex, record] of records.entries()) {
    const entry = { logicalIndex, record }
    if (record.cell.requestOnly === true && metrics.terminalBoundaryHeight !== null) {
      pending.push(entry)
      continue
    }
    const entries = [...pending, entry]
    pending = []
    rows.push({
      entries,
      height: record.collapsedSummaryKind === undefined
        ? metrics.contentHeight
        : metrics.collapsedSummaryHeight,
      key: trajectoryVirtualRecordKey(record),
    })
  }

  if (pending.length > 0 && metrics.terminalBoundaryHeight !== null) {
    rows.push({
      entries: pending,
      height: metrics.terminalBoundaryHeight,
      key: pending.map(candidate => trajectoryVirtualRecordKey(candidate.record)).join('|'),
    })
  }

  return rows
}
