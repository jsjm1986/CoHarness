/**
 * Branded cross-boundary identifiers for managed browser profiles and exclusive leases.
 * @module @deepseek-ai/dsh-browser-profile/brand
 */

import type { Branded } from '@deepseek-ai/dsh-brand'

/** Managed profile UUID or the current root session's temporary browser. */
export type BrowserProfileId = Branded<'BrowserProfileId'>

/**
 * Brand a validated managed browser profile identifier.
 * @param id - profile UUID, `temporary`, or `default` for an omitted selection.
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
