/** Headers filtered by Gateway HTTP and upgrade relays. */
import type { OutgoingHttpHeaders } from 'node:http'

const connectionFields = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]

/**
 * Resolve the fields owned by the current hop, including names declared by its peer.
 * @param connection - received Connection header, normalized to a single field value by Node HTTP.
 * @returns lowercase names to omit before forwarding. The outbound hop sets its own framing and upgrade fields.
 */
export function httpConnectionFields(connection: string | undefined): ReadonlySet<string> {
  const declared = connection?.toLowerCase().split(',').map(name => name.trim()) ?? []
  return new Set([...connectionFields, ...declared])
}

/** Keep Gateway browser state under Gateway control while relaying application cookies.
 * @param headers - mutable headers received from the upstream HTTP or upgrade response.
 */
export function scrubUpstreamBrowserState(headers: OutgoingHttpHeaders): void {
  delete headers['clear-site-data']
  const cookies = headers['set-cookie']
  if (cookies === undefined) return
  const application = (typeof cookies === 'string' ? [cookies] : cookies)
    .filter(cookie => !cookie.split('=', 1)[0]?.trim().toLowerCase().startsWith('hgw_'))
  if (application.length > 0) headers['set-cookie'] = application
  else delete headers['set-cookie']
}
