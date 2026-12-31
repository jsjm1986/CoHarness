/**
 * Managed Browser Profile Service Definition (`ctx.browserProfiles`).
 *
 * Exposes temporary browsers, Runtime-authorized persistent identities, exclusive FIFO
 * lease acquisition, page operations, and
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
  BrowserOperation,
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
  BrowserOperation,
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
   * Acquire or reuse the exclusive lease for one profile.
   * Agent tickets wait for FIFO promotion without exposing the holder's screen. A manual wait retains its place.
   * Interrupting a call can withdraw only a ticket that the Gateway reports as new to that call.
   * @param profileId - target managed browser profile identifier.
   * @param sessionId - root conversation session identifier.
   * @param reason - optional human-readable purpose for audit attribution.
   * @param signal - optional cancellation signal.
   * @returns the acquired lease or the selected identity and its FIFO queue position.
   */
  abstract acquire(
    profileId: BrowserProfileId,
    sessionId: SessionId,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<BrowserProfileAcquireResult>

  /**
   * Operate an authorized browser. A human takeover pauses the call until explicit return. A lost lease fails the call.
   * @param profileId - authorized browser identity.
   * @param sessionId - root conversation holding the lease.
   * @param operation - single navigation, observation or interaction.
   * @param signal - optional cancellation signal.
   * @param readerId - session receiving the page when an agent shares its parent’s lease. Defaults to the lease holder.
   * @returns untrusted page text, or a skipped action after takeover (returned control or missing approval).
   */
  abstract act(profileId: BrowserProfileId, sessionId: SessionId, operation: BrowserOperation, signal?: AbortSignal, readerId?: SessionId): Promise<string | { readonly kind: 'returned' | 'stopped' }>

  /**
   * Hand control to a human. Only the authenticated sidebar can return it.
   * @param profileId - target managed browser profile identifier.
   * @param sessionId - root conversation session identifier.
   * @param reason - optional handoff explanation (e.g. login/2FA/CAPTCHA needed).
   * @param signal - optional cancellation signal.
   * @returns the original lease after explicit return. Cancellation leaves the human in control.
   */
  abstract handoff(
    profileId: BrowserProfileId,
    sessionId: SessionId,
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
