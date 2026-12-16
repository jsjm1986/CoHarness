/** WebSocket close frames reserve two of their 125 payload bytes for the status code. */

/**
 * Bound a close reason without splitting a Unicode character.
 * @param reason - diagnostic text for the peer.
 * @returns the longest complete prefix that fits within 123 UTF-8 bytes.
 */
export function closeReason(reason: string): string {
  const { read } = new TextEncoder().encodeInto(reason, new Uint8Array(123))
  return reason.slice(0, read)
}
