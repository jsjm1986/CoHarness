/** Credential-free per-node rescue discovery; these URLs never convey admission or process control. */
import { z } from 'zod'
import type { RuntimeNodeId } from './runtime-catalog.ts'

/** Credential-free primary and optional backup origins owned by one maintenance node. */
export interface StewardRescueEntry {
  publicUrl: string
  fallbackUrl?: string
}

/**
 * Normalize an independently authenticated rescue root without carrying launch credentials.
 * @param value - operator-supplied absolute HTTPS root URL.
 * @returns canonical origin with a trailing slash.
 * @throws for malformed URLs, non-HTTPS schemes, credentials, query, fragment or a path prefix.
 */
export function stewardRescueUrl(value: string): string {
  let url: URL
  try { url = new URL(value) } catch (_invalidUrl: unknown) { throw new Error('Rescue URL must be an absolute HTTPS root') }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Rescue URL must be an HTTPS origin without credentials, query or path prefix')
  return `${url.origin}/`
}

/**
 * Read the optional main-Gateway discovery map without probing any maintenance service.
 * @param value - HGW_STEWARD_RESCUE_URLS JSON object of HTTPS strings or primary/fallback entries keyed by compute-node UUID;
 * absent disables discovery.
 * @returns canonical primary and optional backup origins indexed by their configured node identities.
 * @throws on invalid UUIDs, unsafe URLs or multiple nodes sharing one rescue origin.
 */
export function parseStewardRescueUrls(value: string | undefined): ReadonlyMap<RuntimeNodeId, StewardRescueEntry> {
  if (value === undefined) return new Map()
  const entry = z.union([z.string(), z.object({ publicUrl: z.string(), fallbackUrl: z.string().optional() }).strict()])
  const rows = z.record(z.string().uuid(), entry).parse(JSON.parse(value))
  const result = new Map<RuntimeNodeId, StewardRescueEntry>(), origins = new Set<string>()
  for (const [id, candidate] of Object.entries(rows)) {
    const nodeId = id.toLowerCase() as RuntimeNodeId
    if (result.has(nodeId)) throw new Error('Each rescue entry must have its own compute-node UUID')
    const raw = typeof candidate === 'string' ? { publicUrl: candidate } : candidate
    const publicUrl = stewardRescueUrl(raw.publicUrl)
    const fallbackUrl = raw.fallbackUrl === undefined ? undefined : stewardRescueUrl(raw.fallbackUrl)
    for (const url of [publicUrl, fallbackUrl]) {
      if (url === undefined) continue
      if (origins.has(url)) throw new Error('Each rescue entry must have its own HTTPS origin')
      origins.add(url)
    }
    result.set(nodeId, { publicUrl, ...(fallbackUrl === undefined ? {} : { fallbackUrl }) })
  }
  return result
}
