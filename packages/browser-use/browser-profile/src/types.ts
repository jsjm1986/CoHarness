/**
 * Public vocabulary for the managed browser profile capability seam.
 * @module @deepseek-ai/dsh-browser-profile
 */

import type { BrowserLeaseId, BrowserProfileId } from './brand.ts'

/** Ownership scope of a managed browser profile. */
export type BrowserProfileScope = 'system' | 'user'

/** Active input/automation owner holding control of an acquired profile lease. */
export type BrowserControlOwner = 'human' | 'agent'

/** Structured error codes thrown by {@link BrowserProfileError}. */
export type BrowserProfileErrorCode =
  | 'BROWSER_PROFILE_FORBIDDEN'
  | 'BROWSER_PROFILE_NOT_FOUND'
  | 'BROWSER_PROFILE_UNAVAILABLE'
  | 'BROWSER_PROFILE_CONFLICT'
  | 'BROWSER_PROFILE_INVALID'
  | 'BROWSER_PROFILE_TRANSPORT'

/** Plaintext non-secret fingerprint summary visible to callers and models. */
export interface BrowserFingerprintSummary {
  readonly platform: string
  readonly locale: string
  readonly timezoneId: string
  readonly viewport: {
    readonly width: number
    readonly height: number
    readonly deviceScaleFactor: number
  }
  readonly collisionKey: string
}

/** Authorized managed browser profile visible to one Runtime session (contains zero credentials). */
export interface AuthorizedBrowserProfile {
  readonly id: BrowserProfileId
  readonly displayName: string
  readonly scope: BrowserProfileScope
  readonly siteTags: readonly string[]
  readonly notes: string | null
  readonly allowAgentUse: boolean
  readonly callerHoldsLease: boolean
  readonly callerQueuePosition: number | null
  readonly occupied: boolean
  readonly controlOwner: BrowserControlOwner | null
  readonly fingerprintSummary: BrowserFingerprintSummary
}

/** Active exclusive lease attached to one root conversation session. */
export interface BrowserProfileLease {
  readonly id: BrowserLeaseId
  readonly fencing: number
  readonly controlOwner: BrowserControlOwner
  readonly handoffReason: string | null
}

/** Outcome of acquiring or reusing exclusive access to a managed browser profile. */
export type BrowserProfileAcquireResult =
  | {
    readonly status: 'acquired'
    readonly lease: BrowserProfileLease
    readonly reused: boolean
    readonly cdpHttpEndpoint: string
    readonly cdpWsEndpoint: string
  }
  | {
    readonly status: 'queued'
    readonly queueId: string
    readonly position: number
    readonly aheadCount: number
    readonly holderUsername: string | null
  }

/** Outcome of releasing an active browser profile lease. */
export interface BrowserProfileReleaseResult {
  readonly releasedLeaseId: BrowserLeaseId | null
  readonly promotedNext: boolean
}
