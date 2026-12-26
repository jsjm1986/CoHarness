/**
 * Proxy exit IP, ASN, datacenter-risk, geo-alignment, and cross-profile IP
 * collision checker for Managed Browser Profiles.
 *
 * Uses Cloudflare `/cdn-cgi/trace` (HTTPS) + Team Cymru DNS TXT ASN lookup
 * (`node:dns/promises`) so checks work reliably across macOS, Linux, and
 * Windows without third-party API keys or GeoIP SaaS dependencies.
 * @module
 */

import { execFile } from 'node:child_process'
import { resolveTxt } from 'node:dns/promises'
import { promisify } from 'node:util'
import { sanitizeProxyForDisplay } from './browser-profile-fingerprint.ts'

const execFileAsync = promisify(execFile)

/** Classified risk tier of a profile's current network exit IP. */
export type ProxyExitRiskLevel = 'low_isp_or_residential' | 'high_datacenter' | 'unknown'

/** Result of probing one proxy (or direct host exit) for IP, ASN, geo, and risk. */
export interface ProxyExitCheckResult {
  readonly proxyServer: string | null
  readonly exitIp: string
  readonly countryCode: string | null
  readonly colo: string | null
  readonly asn: string | null
  readonly org: string | null
  readonly risk: ProxyExitRiskLevel
  readonly riskSignals: readonly string[]
  readonly suggestedTimezone: string | null
  readonly suggestedLocale: string | null
  readonly checkedAt: string
}

/** Injectable low-level network probes for deterministic unit tests. */
export interface ProxyExitProbeDeps {
  readonly fetchTrace?: (proxyServer: string | null, url: string, timeoutMs: number) => Promise<string>
  readonly resolveTxtRecords?: (hostname: string) => Promise<string[][]>
  readonly now?: () => Date
}

const TRACE_URLS = [
  'https://1.1.1.1/cdn-cgi/trace',
  'https://cloudflare.com/cdn-cgi/trace',
] as const

const DATACENTER_ASN_KEYWORDS = [
  'ovh', 'digitalocean', 'amazon', 'aws', 'google cloud', 'google llc', 'microsoft', 'azure',
  'hetzner', 'linode', 'akamai connected cloud', 'vultr', 'choopa', 'alibaba', 'aliyun',
  'tencent', 'oracle', 'cloudflare', 'scaleway', 'contabo', 'leaseweb', 'm247', 'datacamp',
  'zenlayer', 'packet', 'equinix', 'hosting', 'datacenter', 'data center', 'cloud', 'vps',
  'server', 'cogent', 'dmit', 'bandwagon', 'it7', 'racknerd', 'buyvm', 'frantech', 'krypt',
  'hostinger', 'kamatera', 'ionos', 'upcloud', 'cherry servers', 'quadranet', 'psychz',
] as const

const COUNTRY_GEO_DEFAULTS: Readonly<Record<string, { readonly timezoneId: string; readonly locale: string }>> = {
  US: { timezoneId: 'America/Los_Angeles', locale: 'en-US' },
  CA: { timezoneId: 'America/Toronto', locale: 'en-CA' },
  GB: { timezoneId: 'Europe/London', locale: 'en-GB' },
  DE: { timezoneId: 'Europe/Berlin', locale: 'de-DE' },
  FR: { timezoneId: 'Europe/Paris', locale: 'fr-FR' },
  NL: { timezoneId: 'Europe/Amsterdam', locale: 'nl-NL' },
  JP: { timezoneId: 'Asia/Tokyo', locale: 'ja-JP' },
  SG: { timezoneId: 'Asia/Singapore', locale: 'en-SG' },
  HK: { timezoneId: 'Asia/Hong_Kong', locale: 'zh-HK' },
  TW: { timezoneId: 'Asia/Taipei', locale: 'zh-TW' },
  KR: { timezoneId: 'Asia/Seoul', locale: 'ko-KR' },
  CN: { timezoneId: 'Asia/Shanghai', locale: 'zh-CN' },
  AU: { timezoneId: 'Australia/Sydney', locale: 'en-AU' },
  IN: { timezoneId: 'Asia/Kolkata', locale: 'en-IN' },
  BR: { timezoneId: 'America/Sao_Paulo', locale: 'pt-BR' },
}

/** Sample Clash / Mihomo multi-listener YAML snippet for binding per-account proxy ports. */
export const CLASH_MULTIPORT_GUIDE = `listeners:
  - name: account-us
    type: mixed
    port: 7901
    proxy: "美国住宅节点"
  - name: account-jp
    type: mixed
    port: 7902
    proxy: "日本静态节点"
  - name: account-sg
    type: mixed
    port: 7903
    proxy: "新加坡节点"`

/** Parse key=value lines returned by Cloudflare `/cdn-cgi/trace`. */
export function parseCloudflareTrace(raw: string): { readonly ip: string; readonly countryCode: string | null; readonly colo: string | null } {
  const fields: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/u)) {
    const idx = line.indexOf('=')
    if (idx > 0) fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  const ip = fields.ip ?? ''
  if (!ip) throw new Error('Cloudflare trace response did not contain an exit IP')
  const loc = fields.loc && /^[A-Z]{2}$/u.test(fields.loc) ? fields.loc : null
  const colo = fields.colo ? fields.colo : null
  return { ip, countryCode: loc, colo }
}

/** Classify an ASN/organization label into hosting/datacenter risk vs ISP/residential. */
export function classifyProxyExitRisk(asn: string | null, org: string | null): {
  readonly risk: ProxyExitRiskLevel
  readonly signals: readonly string[]
} {
  const combined = `${asn ?? ''} ${org ?? ''}`.trim().toLowerCase()
  if (!combined) return { risk: 'unknown', signals: [] }
  const matched = DATACENTER_ASN_KEYWORDS.filter(keyword => combined.includes(keyword))
  if (matched.length > 0) return { risk: 'high_datacenter', signals: matched }
  return { risk: 'low_isp_or_residential', signals: [] }
}

function reverseIpv4(ip: string): string | null {
  const parts = ip.split('.')
  if (parts.length !== 4 || parts.some(p => !/^\d{1,3}$/u.test(p) || Number(p) > 255)) return null
  return parts.reverse().join('.')
}

async function defaultFetchTrace(proxyServer: string | null, url: string, timeoutMs: number): Promise<string> {
  const args = [
    '-fsSL',
    '--max-time', String(Math.max(2, Math.ceil(timeoutMs / 1000))),
    ...(proxyServer ? ['-x', proxyServer] : ['--noproxy', '*']),
    url,
  ]
  const { stdout } = await execFileAsync('curl', args, { timeout: timeoutMs + 2_000, maxBuffer: 64 * 1024 })
  return stdout
}

/** Lookup authoritative ASN & organization via Team Cymru DNS TXT records (no external CLI required). */
export async function lookupExitIpAsn(
  ip: string,
  resolveTxtFn: (hostname: string) => Promise<string[][]> = resolveTxt,
): Promise<{ readonly asn: string | null; readonly org: string | null }> {
  const reversed = reverseIpv4(ip)
  if (reversed === null) return { asn: null, org: null }
  try {
    const originRecords = await resolveTxtFn(`${reversed}.origin.asn.cymru.com`)
    const first = originRecords[0]?.join('') ?? ''
    const asnNum = first.split('|')[0]?.trim().split(/\s+/u)[0]
    if (!asnNum || !/^\d+$/u.test(asnNum)) return { asn: null, org: null }
    const asn = `AS${asnNum}`
    try {
      const asnRecords = await resolveTxtFn(`${asn}.asn.cymru.com`)
      const asnRow = asnRecords[0]?.join('') ?? ''
      const org = asnRow.split('|')[4]?.trim() || null
      return { asn, org }
    } catch {
      return { asn, org: null }
    }
  } catch {
    return { asn: null, org: null }
  }
}

/**
 * Probe the actual network exit IP, ASN, datacenter risk, and suggested
 * timezone/locale for one browser profile's proxy configuration.
 * @param proxyServer - optional HTTP/HTTPS/SOCKS5 proxy URL (`null` checks direct host exit).
 * @param deps - optional injected probe functions for unit testing.
 * @returns structured exit-IP risk assessment.
 */
export async function probeProxyExit(
  proxyServer: string | null,
  deps: ProxyExitProbeDeps = {},
): Promise<ProxyExitCheckResult> {
  const fetchTrace = deps.fetchTrace ?? defaultFetchTrace
  const resolveTxtFn = deps.resolveTxtRecords ?? resolveTxt
  const now = deps.now ?? (() => new Date())
  const normalizedProxy = proxyServer?.trim() ? proxyServer.trim() : null

  let trace: { readonly ip: string; readonly countryCode: string | null; readonly colo: string | null } | undefined
  for (const url of TRACE_URLS) {
    try {
      const raw = await fetchTrace(normalizedProxy, url, 8_000)
      trace = parseCloudflareTrace(raw)
      break
    } catch {
      // Probe errors can contain the complete proxy command. Try the next trace host.
    }
  }
  if (trace === undefined) {
    throw new Error('Proxy exit probe failed')
  }

  const { asn, org } = await lookupExitIpAsn(trace.ip, resolveTxtFn)
  const { risk, signals } = classifyProxyExitRisk(asn, org)
  const geo = trace.countryCode ? COUNTRY_GEO_DEFAULTS[trace.countryCode] : undefined

  return {
    proxyServer: normalizedProxy === null ? null : sanitizeProxyForDisplay(normalizedProxy),
    exitIp: trace.ip,
    countryCode: trace.countryCode,
    colo: trace.colo,
    asn,
    org,
    risk,
    riskSignals: signals,
    suggestedTimezone: geo?.timezoneId ?? null,
    suggestedLocale: geo?.locale ?? null,
    checkedAt: now().toISOString(),
  }
}

/** Compute same-node exit IP collisions against peer profiles to surface multi-account linkage risks. */
export function findExitIpCollisions(
  target: { readonly id: string; readonly lastExitIp: string | null; readonly siteTags: readonly string[] },
  peers: readonly { readonly id: string; readonly displayName: string; readonly lastExitIp: string | null; readonly siteTags: readonly string[] }[],
): readonly { readonly profileId: string; readonly displayName: string; readonly sharedSiteTags: readonly string[] }[] {
  if (!target.lastExitIp) return []
  const targetTags = new Set(target.siteTags.map(t => t.toLowerCase()))
  const collisions: { readonly profileId: string; readonly displayName: string; readonly sharedSiteTags: readonly string[] }[] = []
  for (const peer of peers) {
    if (peer.id === target.id || peer.lastExitIp !== target.lastExitIp) continue
    const shared = peer.siteTags.filter(t => targetTags.has(t.toLowerCase()))
    collisions.push({ profileId: peer.id, displayName: peer.displayName, sharedSiteTags: shared })
  }
  return collisions
}
