/** The queue owns each published frame. Its byte count and its carriers use the same wire snapshot. */
import type { RpcRequest, ServerRequest } from './api/rpc.ts'

// The Host bundle and a separately installed carrier can load different copies of the RPC module.
const queuedJson = Symbol.for('@deepseek-ai/dsh-host-apiproxy/queued-frame-json')

/**
 * Encode the current fields of a request or reuse a queued publication's wire snapshot.
 * @param frame - server-initiated request whose payload type names the method.
 * @returns the wire envelope as JSON.
 */
export function serverRequestJson(frame: RpcRequest<{ type: string }>): string {
  const snapshot = (frame as { [queuedJson]?: string })[queuedJson]
  if (snapshot !== undefined) return snapshot
  const envelope: ServerRequest = {
    type: 'server-request',
    rpcId: frame.rpcId,
    method: frame.payload.type,
    payload: frame.payload,
  }
  return JSON.stringify(envelope)
}

/**
 * Capture one publication for admission, queue accounting and transmission.
 * @param frame - queue-owned frame. Any later projection must create a new frame.
 * @returns the JSON whose byte length counts toward the queue limit.
 */
export function snapshotQueuedFrame(frame: RpcRequest<{ type: string }>): string {
  const json = serverRequestJson(frame)
  if (Object.isExtensible(frame) && !Object.hasOwn(frame, queuedJson)) Object.defineProperty(frame, queuedJson, { value: json })
  return json
}
