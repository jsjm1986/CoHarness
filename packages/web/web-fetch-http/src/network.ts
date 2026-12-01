/**
 * Public-network resolution and address-pinned HTTP transport for `web-fetch-http`.
 * One DNS answer set is validated before Undici receives it through a custom lookup,
 * so the connection cannot resolve the hostname again to a private address.
 *
 * @module @deepseek-ai/dsh-web-fetch-http/network
 */

import { lookup as systemLookup } from 'node:dns/promises'
import type { LookupAddress, LookupOptions } from 'node:dns'
import { isIP } from 'node:net'
import type { Dispatcher, Response } from 'undici'

import ipaddr from 'ipaddr.js'
import { proxyRouteFor } from '@deepseek-ai/dsh-http-proxy'
import { WebError } from '@deepseek-ai/dsh-web'
import { deadline } from '@deepseek-ai/dsh-timeout'

/** One address resolved and retained for the subsequent pinned connection. */
export interface PublicAddress {
  /** Canonical textual IPv4 or IPv6 address. */
  readonly address: string
  /** Address family accepted by Node's connection lookup callback. */
  readonly family: 4 | 6
}

/** The result of one address-pinned request; closing releases its private pool. */
export interface PinnedResponse {
  /** HTTP response whose body remains readable until `close()` is called. */
  readonly response: Response
  /** Release the request's dispatcher after the response body is consumed or cancelled. */
  close(): Promise<void>
}

function fetchPublicPage(
  fetch: typeof import('undici').fetch, dispatcher: Dispatcher, url: URL, headers: Record<string, string>,
  signal: AbortSignal, body?: string,
): Promise<Response> {
  // proxy-exempt: the caller supplies the policy-selected dispatcher or a request-owned pinned transport.
  return fetch(url, {
    ...(body === undefined ? { method: 'GET', redirect: 'manual' as const } : { method: 'POST', redirect: 'error' as const, body }),
    headers, signal, dispatcher,
  })
}

function ownPublicResponse(dispatcher: Dispatcher, response: Response): PinnedResponse {
  return { response, close: async () => { await dispatcher.close() } }
}

/** Resolver signature used to test public-address policy without process DNS changes. */
export type AddressResolver = (hostname: string, options: { all: true; order: 'verbatim' }) => Promise<LookupAddress[]>

/** RFC 6052 prefix lengths that may carry an IPv4 destination through NAT64. */
const RFC6052_PREFIX_LENGTHS = [32, 40, 48, 56, 64, 96] as const
const IPV4ONLY_DISCOVERY_HOST = 'ipv4only.arpa'
const IPV4ONLY_SENTINELS = new Set(['192.0.0.170', '192.0.0.171'])

interface Nat64Prefix {
  readonly bytes: readonly number[]
  readonly length: typeof RFC6052_PREFIX_LENGTHS[number]
}

/**
 * Return whether an address is globally reachable unicast. IPv4-mapped IPv6 is
 * classified by its embedded IPv4 address; transition and translation prefixes
 * remain blocked because their eventual IPv4 destination cannot be pinned here.
 *
 * @param input - textual IPv4 or IPv6 address.
 * @returns true only for a public unicast destination.
 */
export function isPublicIpAddress(input: string): boolean {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6
  try {
    parsed = ipaddr.parse(stripIpv6Brackets(input))
  } catch {
    return false
  }
  if (parsed instanceof ipaddr.IPv4) return parsed.range() === 'unicast'
  if (parsed.isIPv4MappedAddress()) return parsed.toIPv4Address().range() === 'unicast'
  return parsed.range() === 'unicast'
}

/** DNS64 verification options for direct and proxy routes. */
export interface Dns64Verification {
  /** Additional DNS64 probe deadline in milliseconds, within the request lifetime. */
  timeoutMs: number
  /** A pinned direct transport may use verified IPv4 when DNS64 discovery fails. */
  ipv4Fallback: boolean
}

/** Default additional time allowed for DNS64 prefix discovery. */
export const DEFAULT_DNS64_DISCOVERY_TIMEOUT_MS = 1_500

/**
 * Resolve a hostname once and reject the complete answer set if any destination
 * is not public. The returned addresses are the only ones the transport may use.
 *
 * @param hostname - URL hostname, including brackets when it is an IPv6 literal.
 * @param signal - aborts the wait for system resolution; an in-flight OS lookup may finish unused.
 * @param resolver - lookup implementation, overridden only by focused tests.
 * @param verification - DNS64 probe deadline and whether the planned transport pins IPv4.
 * @returns the validated, non-empty address set.
 */
export async function resolvePublicAddresses(
  hostname: string,
  signal: AbortSignal,
  resolver: AddressResolver = systemLookup,
  verification: Dns64Verification = { timeoutMs: DEFAULT_DNS64_DISCOVERY_TIMEOUT_MS, ipv4Fallback: true },
): Promise<PublicAddress[]> {
  const unbracketed = stripIpv6Brackets(hostname)
  const literalFamily = isIP(unbracketed)
  const resolved = literalFamily === 0
    ? await raceWithSignal(resolver(unbracketed, { all: true, order: 'verbatim' }), signal)
    : [{ address: unbracketed, family: literalFamily }]

  if (resolved.length === 0) {
    throw new WebError(`hostname "${hostname}" resolved to no addresses`, 'WEB_PROVIDER_ERROR')
  }

  const addresses: PublicAddress[] = []
  for (const entry of resolved) {
    if ((entry.family !== 4 && entry.family !== 6) || isIP(entry.address) !== entry.family) {
      throw new WebError(`hostname "${hostname}" resolved to an invalid IP address`, 'WEB_PROVIDER_ERROR')
    }
    if (!isPublicIpAddress(entry.address)) {
      throw new WebError(`URL hostname "${hostname}" resolves to a non-public IP address`, 'WEB_BLOCKED_URL')
    }
    addresses.push({ address: entry.address, family: entry.family })
  }
  if (!addresses.some(entry => entry.family === 6)) return addresses

  using probe = deadline(signal, verification.timeoutMs, 'WEB_DNS64_DISCOVERY')
  let prefixes: Nat64Prefix[]
  try {
    prefixes = await discoverNat64Prefixes(probe.signal, resolver)
  } catch (error) {
    signal.throwIfAborted()
    const ipv4 = addresses.filter(entry => entry.family === 4)
    if (verification.ipv4Fallback && ipv4.length > 0) return ipv4
    throw error
  }
  for (const entry of addresses) {
    const translatedIpv4 = translatedIpv4Address(entry.address, prefixes)
    if (translatedIpv4 !== undefined && !isPublicIpAddress(translatedIpv4)) {
      throw new WebError(`URL hostname "${hostname}" resolves through NAT64 to a non-public IPv4 address`, 'WEB_BLOCKED_URL')
    }
  }
  return addresses
}

/** Discover the active DNS64 prefix set using RFC 7050's reserved hostname. */
async function discoverNat64Prefixes(signal: AbortSignal, resolver: AddressResolver): Promise<Nat64Prefix[]> {
  const discovered = await raceWithSignal(
    resolver(IPV4ONLY_DISCOVERY_HOST, { all: true, order: 'verbatim' }),
    signal,
  )
  const prefixes: Nat64Prefix[] = []
  const seen = new Set<string>()
  for (const entry of discovered) {
    if (entry.family !== 6 || isIP(entry.address) !== 6) continue
    const bytes = ipaddr.parse(entry.address).toByteArray()
    for (const length of RFC6052_PREFIX_LENGTHS) {
      const embedded = embeddedIpv4Address(bytes, length)
      if (embedded === undefined || !IPV4ONLY_SENTINELS.has(embedded)) continue
      const prefixBytes = bytes.slice(0, length / 8)
      const key = `${String(length)}:${prefixBytes.join('.')}`
      if (seen.has(key)) continue
      seen.add(key)
      prefixes.push({ bytes: prefixBytes, length })
    }
  }
  return prefixes
}

/** Return the RFC 6052-embedded IPv4 address when an IPv6 address matches a discovered prefix. */
function translatedIpv4Address(input: string, prefixes: readonly Nat64Prefix[]): string | undefined {
  if (isIP(input) !== 6) return undefined
  const bytes = ipaddr.parse(input).toByteArray()
  for (const prefix of prefixes) {
    if (!prefix.bytes.every((byte, index) => bytes[index] === byte)) continue
    const embedded = embeddedIpv4Address(bytes, prefix.length)
    if (embedded !== undefined) return embedded
  }
  return undefined
}

/** Extract one IPv4 address from an RFC 6052 IPv6 layout. */
function embeddedIpv4Address(bytes: readonly number[], prefixLength: Nat64Prefix['length']): string | undefined {
  if (prefixLength === 96) return bytes.slice(12, 16).join('.')
  if (bytes[8] !== 0) return undefined
  const prefixBytes = prefixLength / 8
  const beforeReservedOctet = 8 - prefixBytes
  const ipv4 = [
    ...bytes.slice(prefixBytes, prefixBytes + beforeReservedOctet),
    ...bytes.slice(9, 9 + 4 - beforeReservedOctet),
  ]
  return ipv4.join('.')
}

/**
 * Fetch through an agent whose lookup callback returns only the already validated address set. The
 * URL hostname remains intact for HTTP Host and TLS SNI.
 *
 * The agent is this request's own because the address set is: pinning is how this package refuses a
 * DNS answer that changes between validation and connection, and it may not apply process-wide —
 * an operator-configured MCP server or model endpoint on loopback is a supported destination, and
 * only the URLs this tool fetches are the model's to choose.
 *
 * @param url - validated HTTP(S) URL the policy does not route through a proxy.
 * @param addresses - public addresses returned by {@link resolvePublicAddresses}.
 * @param headers - request headers.
 * @param signal - request and body-read cancellation signal.
 * @param body - JSON for a POST that refuses redirects; omit for a GET.
 * @returns a response plus the disposer its consumer must call.
 */
export async function requestPinned(
  url: URL,
  addresses: readonly PublicAddress[],
  headers: Record<string, string>,
  signal: AbortSignal,
  body?: string,
): Promise<PinnedResponse> {
  // Keep the Node-only transport out of browser-worker startup. The preview can load the provider
  // and fail loud at its DNS stub without evaluating Undici; a real request resolves it here.
  const { Agent, fetch } = await import('undici')
  // Reached only where `proxyRouteFor` reported no proxy for this URL, and the pinned lookup this
  // agent carries is per-request state the process-wide dispatcher cannot hold.
  // proxy-exempt: pinning one request's validated addresses, on a URL the policy routes directly.
  const dispatcher = new Agent({ autoSelectFamily: true, connect: { lookup: createPinnedLookup(addresses) } })
  try {
    return ownPublicResponse(dispatcher, await fetchPublicPage(fetch, dispatcher, url, headers, signal, body))
  } catch (error: unknown) {
    await dispatcher.close()
    throw error
  }
}

/**
 * Fetch through the dispatcher the proxy policy already installed, letting the proxy resolve the
 * origin.
 *
 * The caller has validated the hostname. An operator-approved proxy applies its own target policy
 * and performs origin lookup. The dispatcher is process-wide and callers share its connection pool.
 *
 * @param dispatcher - the route's dispatcher, from `proxyRouteFor`.
 * @param url - validated HTTP(S) URL the policy routes through a proxy.
 * @param headers - request headers.
 * @param signal - request and body-read cancellation signal.
 * @param body - JSON for a POST that refuses redirects; omit for a GET.
 * @returns a response plus a disposer that releases nothing, so both paths close alike.
 */
export async function requestVia(
  dispatcher: Dispatcher,
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
  body?: string,
): Promise<PinnedResponse> {
  const { fetch } = await import('undici')
  const response = await fetchPublicPage(fetch, dispatcher, url, headers, signal, body)
  return { response, close: () => Promise.resolve() }
}

/**
 * Tunnel an HTTP(S) request through the selected proxy to an already validated address.
 * The inner request retains the original URL for HTTP Host and TLS identity verification.
 * @param proxy - the transport's captured HTTP(S) proxy URI.
 * @param url - validated original request URL.
 * @param addresses - all eligible pinned addresses in resolver order.
 * @param headers - request headers inside the tunnel.
 * @param signal - cancellation and the shared request deadline.
 * @param body - JSON for a POST that refuses redirects; omit for a GET.
 * @returns a response plus the disposer of this request's private tunnel.
 */
export async function requestViaPinned(
  proxy: string, url: URL, addresses: readonly PublicAddress[], headers: Record<string, string>, signal: AbortSignal, body?: string,
): Promise<PinnedResponse> {
  const { Pool, ProxyAgent, fetch } = await import('undici')
  let lastFailure: unknown
  for (const entry of addresses) {
    signal.throwIfAborted()
    const port = url.port || (url.protocol === 'https:' ? '443' : '80')
    const destination = `${entry.family === 6 ? `[${entry.address}]` : entry.address}:${port}`
    const tunnel = { established: false }
    // proxy-exempt: the captured policy proxy with a private CONNECT destination.
    const dispatcher = new ProxyAgent({ uri: proxy, proxyTunnel: true, clientFactory(origin, options) {
      return new Pool(origin, options).compose(dispatch => (request, handler) => dispatch({
        ...request, path: destination,
        // ProxyAgent supplies an object here, including any configured proxy authentication.
        headers: { ...request.headers as Record<string, string>, host: destination },
      }, {
        onRequestStart: (...args) => { handler.onRequestStart?.(...args) },
        onRequestUpgrade: (...args) => {
          tunnel.established = args[1] === 200
          handler.onRequestUpgrade?.(...args)
        },
        onResponseStart: (...args) => { handler.onResponseStart?.(...args) },
        onResponseError: (...args) => { handler.onResponseError?.(...args) },
      }))
    } })
    try {
      return ownPublicResponse(dispatcher, await fetchPublicPage(fetch, dispatcher, url, headers, signal, body))
    } catch (error: unknown) {
      await dispatcher.destroy()
      if (tunnel.established || signal.aborted) throw error
      lastFailure = error
    }
  }
  throw new WebError('The proxy could not open a tunnel to a verified Web address.', 'WEB_PROVIDER_ERROR', { cause: lastFailure })
}

/** Production network operations kept as an object so provider tests can replace resolution only. */
export const publicHttpNetwork = {
  resolve: (hostname: string, signal: AbortSignal, verification?: Dns64Verification) =>
    resolvePublicAddresses(hostname, signal, undefined, verification),
  request: requestPinned,
  requestVia,
  requestViaPinned,
}

/** Public destination policy for a single HTTP request. */
export interface PublicWebRequestOptions {
  /** Allow only these proxies to resolve the origin themselves. Omit in standalone compositions. */
  trustedProxyOrigins?: readonly string[]
  /** Milliseconds allowed for DNS64 discovery within the request lifetime. */
  dns64DiscoveryTimeoutMs?: number
  /** Resolve and validate the hostname. Defaults to the system public-address resolver. */
  resolve?: typeof publicHttpNetwork.resolve
  /** JSON for a POST with redirects disabled. Omit for a GET with manual redirects. */
  body?: string
}

/**
 * Send one request to a verified public destination. An explicitly trusted
 * proxy may resolve the origin and enforce its own destination policy.
 * @param url - absolute HTTP(S) destination without URL credentials.
 * @param headers - request headers.
 * @param signal - cancels resolution, dispatch, and body reads.
 * @param options - proxy approval, resolution, and request body.
 * @returns the response and the disposer to call after consuming the body.
 */
export async function requestPublicWeb(
  url: URL, headers: Record<string, string>, signal: AbortSignal, options: PublicWebRequestOptions = {},
): Promise<PinnedResponse> {
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') {
    throw new WebError('The Web endpoint must be an HTTP(S) URL without credentials.', 'WEB_BLOCKED_URL')
  }
  if (options.body !== undefined && url.hash !== '') {
    throw new WebError('The Web API endpoint must be a URL without a fragment.', 'WEB_BLOCKED_URL')
  }
  const route = proxyRouteFor(url)
  const addresses = await (options.resolve ?? publicHttpNetwork.resolve)(url.hostname, signal, {
    timeoutMs: options.dns64DiscoveryTimeoutMs ?? DEFAULT_DNS64_DISCOVERY_TIMEOUT_MS,
    ipv4Fallback: !route.proxied,
  })
  if (!route.proxied) return await publicHttpNetwork.request(url, addresses, headers, signal, options.body)
  const trusted = options.trustedProxyOrigins
  if (trusted !== undefined && !trusted.includes(new URL(route.proxy).origin)) {
    return await publicHttpNetwork.requestViaPinned(route.proxy, url, addresses, headers, signal, options.body)
  }
  return await publicHttpNetwork.requestVia(route.dispatcher, url, headers, signal, options.body)
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void

/**
 * Build the connector lookup that serves a fixed validated answer set.
 *
 * @param addresses - public addresses retained from the preceding resolution.
 * @returns a Node-compatible lookup callback that performs no network resolution.
 */
export function createPinnedLookup(addresses: readonly PublicAddress[]): (
  hostname: string,
  options: LookupOptions,
  callback: LookupCallback,
) => void {
  return (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    const family = typeof options.family === 'number'
      ? options.family
      : options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : 0
    const eligible = family === 0 ? addresses : addresses.filter(address => address.family === family)
    const selected = eligible[0]
    if (selected === undefined) {
      const error = Object.assign(new Error(`no validated address for ${hostname} in family ${family}`), {
        code: 'ENOTFOUND',
        hostname,
      })
      callback(error, options.all === true ? [] : '', family)
      return
    }
    if (options.all === true) {
      callback(null, eligible.map(address => ({ ...address })))
      return
    }
    callback(null, selected.address, selected.family)
  }
}

/** Race a non-cancellable OS lookup without letting it delay tool cancellation. */
function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const abortError = () => new Error('web fetch aborted during hostname resolution', { cause: signal.reason })
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const abort = () => { reject(abortError()) }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => { signal.removeEventListener('abort', abort) })
  })
}

/** WHATWG URL retains brackets around IPv6 hostnames; IP parsers do not. */
function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}
