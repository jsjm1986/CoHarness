/**
 * Branded cross-boundary identifiers for managed browser profiles and exclusive leases.
 * @module @deepseek-ai/dsh-browser-profile/brand
 */

import type { Branded } from '@deepseek-ai/dsh-brand'

/** Opaque durable identifier of one managed browser profile. */
export type BrowserProfileId = Branded<'BrowserProfileId'>

/**
 * Brand a validated managed browser profile identifier.
 * @param id - raw profile UUID string.
 * @returns branded {@link BrowserProfileId}.
 */
export function BrowserProfileId(id: string): BrowserProfileId {
  return id as BrowserProfileId
}

/** Opaque durable identifier of one exclusive browser profile lease. */
export type BrowserLeaseId = Branded<'BrowserLeaseId'>

/**
 * Brand a validated browser profile lease identifier.
 * @param id - raw lease UUID string.
 * @returns branded {@link BrowserLeaseId}.
 */
export function BrowserLeaseId(id: string): BrowserLeaseId {
  return id as BrowserLeaseId
}
