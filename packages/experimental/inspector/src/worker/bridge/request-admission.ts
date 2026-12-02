/** Request authority and browser-origin checks for the loopback Inspector listener. */
import type { IncomingMessage } from 'node:http'

/**
 * Check the HTTP authority before discovery, debugger selection or Client ingest.
 * @param headers - individual wire header values, including duplicates.
 * @param port - actual TCP listener port, after port selection.
 * @param purpose - Client ingest also requires its own token and configured origin check.
 * @returns whether this connection may proceed to the selected handler.
 */
export function admitsInspectorRequest(
  headers: IncomingMessage['headersDistinct'], port: number, purpose: 'debugger' | 'ingest',
): boolean {
  const host = headers.host?.[0]?.toLowerCase()
  if (host === undefined || headers.host?.length !== 1) return false
  const name = host.split(':', 1)[0]
  if (name !== '127.0.0.1' && name !== 'localhost') return false
  if (host !== `${name}:${port}` && !(port === 80 && host === name)) return false
  if (headers.origin === undefined) return true
  if (headers.origin.length !== 1) return false
  const origin = headers.origin[0]
  return purpose === 'ingest' || origin === 'devtools://devtools'
    || origin === `http://${port === 80 ? name : host}`
}
