/** Browser-safe desktop confirmation data; no Host service declarations. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** A configured native provider cannot operate a missing or explicitly disabled desktop. */
export type ComputerUseUnavailableReason = 'headless' | 'disabled'

/** Current provider availability, or current-user confirmation when a desktop policy exists. */
export type DesktopStatus = DesktopConfirmation | { readonly unavailableReason: ComputerUseUnavailableReason } | null

/** One window picture for the operator who started the current task. */
export interface DesktopFrame {
  /** Changes with the picture; repeating it lets the Host omit an unchanged frame. */
  id: string
  mediaType: 'image/png' | 'image/webp'
  /** Encoded picture as base64. */
  data: string
  /** Host time at which the driver returned the picture, in epoch milliseconds. */
  capturedAt: number
  /** Application and window names reported by the driver. */
  app?: string
  title?: string
}

/** Private window preview offered to the current operator. */
export interface DesktopPreview {
  /** Interval for requesting further frames; absent when the Host announces each new frame. */
  intervalMs?: number
  /** Omitted on status checks, for an unchanged frame and while no window is observed. */
  frame?: DesktopFrame
}

/** Live desktop phase of one root conversation, including its subagents. */
export type DesktopActivity =
  /** An operation waits for a participant to apply for the desktop. */
  | { phase: 'applying' }
  /** Another conversation holds the desktop; `position` starts at 1. */
  | { phase: 'waiting'; position: number }
  /** This conversation holds the desktop. */
  | { phase: 'held' }

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A conversation's desktop phase or window picture changed. Readers fetch the
     * current state under their own authority; the event carries no desktop data.
     * @mode emit
     * @param sessionId - root Session that owns the desktop workflow.
     */
    'computer-use/activity'(sessionId: SessionId): void
  }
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
  /** The account's application is current; it expires after `idleTtlMs` without a desktop operation. */
  confirmed: boolean
  occupancy: DesktopOccupancy
  /** Time without a desktop operation after which an application expires and the desktop is released. */
  idleTtlMs: number
  /** Omitted while this conversation neither requests nor holds the desktop. */
  activity?: DesktopActivity
  /** Only present when an installed provider offers private preview to this operator. */
  preview?: DesktopPreview
}
