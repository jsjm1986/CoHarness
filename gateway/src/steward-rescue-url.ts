/** Credential-free per-node rescue discovery; these URLs never convey admission or process control. */
import { z } from 'zod'
import type { RuntimeNodeId } from './runtime-catalog.ts'

/** Credential-free destinations owned by one maintenance node. */
export interface StewardRescueEntry {
  publicUrl: string
  fallbackUrl?: string
  /** Independent console served at /console/ on the primary rescue origin. */
  consoleUrl?: string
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
 * @param value - HGW_STEWARD_RESCUE_URLS JSON object of HTTPS roots or destination entries keyed by compute-node UUID;
 * absent disables discovery.
 * @param consoleAddress - optional HGW_STEWARD_RESCUE_CONSOLE_URL, kept separate for older Gateways.
 * @returns canonical rescue destinations indexed by their configured node identities.
 * @throws on invalid UUIDs, unsafe URLs or multiple nodes sharing one rescue origin.
 */
export function parseStewardRescueUrls(value: string | undefined, consoleAddress?: string): ReadonlyMap<RuntimeNodeId, StewardRescueEntry> {
  if (value === undefined && consoleAddress === undefined) return new Map()
  const external = consoleAddress === undefined ? undefined : new URL(consoleAddress).href
  let consoleOwner: RuntimeNodeId | undefined
  const entry = z.union([z.string(), z.object({
    publicUrl: z.string(),
    fallbackUrl: z.string().optional(),
    consoleUrl: z.string().optional(),
  }).strict()])
  const rows = z.record(z.string().uuid(), entry).parse(value === undefined ? {} : JSON.parse(value))
  const result = new Map<RuntimeNodeId, StewardRescueEntry>(), origins = new Set<string>()
  for (const [id, candidate] of Object.entries(rows)) {
    const nodeId = id.toLowerCase() as RuntimeNodeId
    if (result.has(nodeId)) throw new Error('Each rescue entry must have its own compute-node UUID')
    const raw = typeof candidate === 'string' ? { publicUrl: candidate } : candidate
    const publicUrl = stewardRescueUrl(raw.publicUrl)
    const fallbackUrl = raw.fallbackUrl === undefined ? undefined : stewardRescueUrl(raw.fallbackUrl)
    const path = new URL('console/', publicUrl).href
    const consoleUrl = raw.consoleUrl === undefined ? (external === path ? external : undefined) : new URL(raw.consoleUrl).href
    if (consoleUrl !== undefined) {
      if (consoleUrl !== path) throw new Error('Rescue console URL must be /console/ on the primary HTTPS rescue origin')
      if (consoleOwner !== undefined || (external !== undefined && external !== consoleUrl)) {
        throw new Error('Configure only one rescue console origin')
      }
      consoleOwner = nodeId
    }
    for (const url of [publicUrl, fallbackUrl]) {
      if (url === undefined) continue
      if (origins.has(url)) throw new Error('Each rescue entry must have its own HTTPS origin')
      origins.add(url)
    }
    result.set(nodeId, { publicUrl, ...(fallbackUrl === undefined ? {} : { fallbackUrl }),
      ...(consoleUrl === undefined ? {} : { consoleUrl }) })
  }
  if (external !== undefined && consoleOwner === undefined) {
    throw new Error('HGW_STEWARD_RESCUE_CONSOLE_URL must be /console/ on a configured primary HTTPS rescue origin')
  }
  return result
}
