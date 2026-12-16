/** Browser-safe desktop confirmation data; no Host service declarations. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** A configured native provider cannot operate a missing or explicitly disabled desktop. */
export type ComputerUseUnavailableReason = 'headless' | 'disabled'

/** Current provider availability, or current-user confirmation when a desktop policy exists. */
export type DesktopStatus = DesktopConfirmation | { readonly unavailableReason: ComputerUseUnavailableReason } | null

/** Optional live preview for one explicitly requested Web frame. */
export interface DesktopPreview {
  /** Minimum interval before requesting another frame. */
  intervalMs: number
  /** Single-window PNG as base64. Omitted on status checks and when no window is selected. */
  png?: string
}

/** Live coordinator occupancy of the addressed desktop resource. */
export interface DesktopOccupancy {
  /** The resource accepts new work; `unavailable` blocks every caller. */
  available: boolean
  /** Some root workflow currently holds or is settling the exclusive grant. */
  inUse: boolean
  /** The held grant belongs to this confirmation's root Session. */
  heldByThisSession: boolean
  /** Acquisitions queued behind the current holder. */
  queued: number
}

/** Current interactive user's confirmation for one node-local root workflow. */
export interface DesktopConfirmation {
  rootSessionId: SessionId
  nodeId: string
  desktop: string
  userId: number
  eligible: boolean
  confirmed: boolean
  occupancy: DesktopOccupancy
  /** Only present when an installed provider offers private preview to this operator. */
  preview?: DesktopPreview
}
