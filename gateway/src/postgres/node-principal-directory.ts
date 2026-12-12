import { createPublicKey, type KeyObject } from 'node:crypto'
import type { PostgresRuntimeContext } from './runtime-context.ts'

/**
 * Select the issuer's current key and managed lease in a caller-owned statement.
 * @param issuerParameter - parameter containing the issuer UUID in that statement.
 * @returns SQL using parameter 1 for the tenant UUID and the given parameter for the issuer.
 */
export function nodePrincipalKeyQuery(issuerParameter: 2 | 5): string {
  return `SELECT n.principal_public_key::text pem,
         (SELECT max(a.lease_expires_at) FROM harness.node_agents a
           WHERE a.organization_id=n.organization_id AND a.node_id=n.id
             AND a.attachment_state='managed') lease_exp
       FROM harness.compute_nodes n
       WHERE n.organization_id=$1 AND n.id=$${issuerParameter} AND n.status='active'
         AND (NOT EXISTS (SELECT 1 FROM harness.node_agents a
             WHERE a.organization_id=n.organization_id AND a.node_id=n.id)
           OR EXISTS (SELECT 1 FROM harness.node_agents a
               WHERE a.organization_id=n.organization_id AND a.node_id=n.id
                 AND a.attachment_state='managed' AND a.lease_expires_at>clock_timestamp()))`
}

/**
 * Resolve the Ed25519 principal public key another Gateway published on its
 * compute_nodes row. Issuance requires a live managed agent lease, or no
 * agent row at all — directly provisioned gateways such as the center never
 * enroll, and their revocation is the row status itself. A detached or
 * expired agent's key must not verify forwarded assertions.
 * Verdicts are memoized for ttlMs bounded by the lease deadline read in the
 * same query; callers subscribe to the access monitor to clear entries on
 * revocation, so a stale row can outlive its credential by at most the
 * memoization window.
 */
export class NodePrincipalDirectory {
  private readonly keys = new Map<string, { pem: string | null; expiresAt: number }>()
  private generation = 0

  constructor(
    private readonly context: PostgresRuntimeContext,
    private readonly ttlMs: number,
  ) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error('principal directory ttl must be a positive safe integer')
  }

  /** Clear the directory. Earlier reads can finish for their callers but cannot refill the cache. */
  invalidate(): void {
    this.generation++
    this.keys.clear()
  }

  /**
   * Read previously published key bytes for signature verification pending fresh admission.
   * The returned bytes alone prove neither current publication nor a live issuer lease.
   * @param nodeId - claiming Gateway's compute node id from the assertion.
   * @returns PEM from the bounded directory, or null without a previously published key.
   */
  publishedKeyCandidate(nodeId: string): string | null {
    return this.keys.get(nodeId)?.pem ?? null
  }

  /**
   * Return the issuer's published key while its agent lease is live.
   * @param nodeId - claiming Gateway's compute node id from the assertion.
   * @returns SPKI public key, or null when unknown, unpublished, or unleased.
   */
  async issuerKey(nodeId: string): Promise<KeyObject | null> {
    const cached = this.keys.get(nodeId)
    if (cached !== undefined && cached.expiresAt > Date.now()) {
      return cached.pem === null ? null : createPublicKey(cached.pem)
    }
    const generation = this.generation
    const result = await this.context.pool.query<{ pem: string | null; lease_exp: Date | null }>(nodePrincipalKeyQuery(2),
      [this.context.organizationId, nodeId])
    const pem = result.rows[0]?.pem ?? null
    const key = pem === null ? null : createPublicKey(pem)
    if (generation !== this.generation) return key
    // Negative verdicts are memoized too: the forward header is client-settable,
    // so an unknown issuer would otherwise cost a database read per request.
    // Enrollment clears the entry through the access monitor's invalidate().
    // Evict the oldest entry rather than clearing the map: spraying distinct
    // issuer ids would otherwise flush every legitimate cached key as well.
    if (this.keys.size >= 64) {
      const oldest = this.keys.keys().next().value
      if (oldest !== undefined) this.keys.delete(oldest)
    }
    const row = result.rows[0]
    // A cached positive verdict never outlives the lease it was read under;
    // direct gateways carry no agent row and stay bounded by the plain TTL.
    const leaseExpiry = row?.lease_exp === null || row?.lease_exp === undefined ? Infinity : row.lease_exp.getTime()
    this.keys.set(nodeId, { pem, expiresAt: Math.min(Date.now() + this.ttlMs, leaseExpiry) })
    return key
  }
}
