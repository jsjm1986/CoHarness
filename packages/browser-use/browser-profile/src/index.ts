/**
 * Managed Browser Profile Service Definition (`ctx.browserProfiles`).
 *
 * Exposes Runtime-authorized persistent browser identities, exclusive FIFO
 * lease acquisition returning a lease-gated Filtered CDP endpoint, and
 * human-agent handoff without ever revealing cookies or credentials to Runtimes.
 * @module @deepseek-ai/dsh-browser-profile
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { BrowserLeaseId, BrowserProfileId } from './brand.ts'
import type {
  AuthorizedBrowserProfile,
  BrowserControlOwner,
  BrowserFingerprintSummary,
  BrowserProfileAcquireResult,
  BrowserProfileErrorCode,
  BrowserProfileLease,
  BrowserProfileReleaseResult,
  BrowserProfileScope,
} from './types.ts'

export { BrowserLeaseId, BrowserProfileId }
export type {
  AuthorizedBrowserProfile,
  BrowserControlOwner,
  BrowserFingerprintSummary,
  BrowserProfileAcquireResult,
  BrowserProfileErrorCode,
  BrowserProfileLease,
  BrowserProfileReleaseResult,
  BrowserProfileScope,
}

/** Typed failure for managed browser profile operations. */
export class BrowserProfileError extends Error {
  constructor(message: string, readonly code: BrowserProfileErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'BrowserProfileError'
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    browserProfiles: BrowserProfiles
  }
}

/**
 * Capability seam for managed persistent browser profiles and exclusive
 * human-agent collaboration leases.
 */
export abstract class BrowserProfiles extends Service {
  constructor(ctx: Context) {
    super(ctx, 'browserProfiles')
  }

  /**
   * List managed browser profiles authorized for the caller's Runtime and session.
   * @param sessionId - root conversation session identifier.
   * @param signal - optional cancellation signal.
   * @returns authorized profile metadata without cookies or secrets.
   */
  abstract list(sessionId: SessionId, signal?: AbortSignal): Promise<readonly AuthorizedBrowserProfile[]>

  /**
   * Acquire or reuse the exclusive lease for one profile and obtain its lease-gated Filtered CDP endpoint.
   * When another session holds the profile, enqueues the caller strictly without exposing the holder's screen.
   * @param profileId - target managed browser profile identifier.
   * @param sessionId - root conversation session identifier.
   * @param reason - optional human-readable purpose for audit attribution.
   * @param signal - optional cancellation signal.
   * @returns either the acquired lease with Filtered CDP endpoints or the FIFO queue position.
   */
  abstract acquire(
    profileId: BrowserProfileId,
    sessionId: SessionId,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<BrowserProfileAcquireResult>

  /**
   * Transition active control between `'human'` and `'agent'` on an already-held lease.
   * @param profileId - target managed browser profile identifier.
   * @param sessionId - root conversation session identifier.
   * @param controlOwner - next active controller (`'human'` or `'agent'`).
   * @param reason - optional handoff explanation (e.g. login/2FA/CAPTCHA needed).
   * @param signal - optional cancellation signal.
   * @returns updated lease state.
   */
  abstract handoff(
    profileId: BrowserProfileId,
    sessionId: SessionId,
    controlOwner: BrowserControlOwner,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<BrowserProfileLease>

  /**
   * Release the caller's active lease on a profile so queued sessions can proceed.
   * @param profileId - target managed browser profile identifier.
   * @param sessionId - root conversation session identifier.
   * @param reason - optional release reason.
   * @param signal - optional cancellation signal.
   * @returns release receipt.
   */
  abstract release(
    profileId: BrowserProfileId,
    sessionId: SessionId,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<BrowserProfileReleaseResult>

  /**
   * Remove the caller's session from the wait queue for a profile.
   * @param profileId - target managed browser profile identifier.
   * @param sessionId - root conversation session identifier.
   * @param signal - optional cancellation signal.
   * @returns true if a queued entry was cancelled.
   */
  abstract cancelQueue(
    profileId: BrowserProfileId,
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<boolean>
}
