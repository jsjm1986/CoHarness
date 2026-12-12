/** HTTP origin used by the mock listener and its pre-listen announcement. */

import { isIP } from 'node:net'

/**
 * Format the configured host and port as an HTTP origin.
 * @param host - listener hostname or unbracketed IP address.
 * @param port - requested or bound listener port.
 * @returns an origin with brackets around IPv6 literals.
 */
export function listenerOrigin(host: string, port: number): string {
  return `http://${isIP(host) === 6 ? `[${host}]` : host}:${port}`
}
