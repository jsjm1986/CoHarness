/** End-to-end browser model discovery deadline and disconnect ownership. */
import type { IncomingMessage, ServerResponse } from 'node:http'

/** The configured time for one model discovery request elapsed. */
export class ModelDiscoveryTimeout extends Error {
  constructor() { super('model-discovery-timeout') }
}

/**
 * Pass one deadline and client lifetime through credential preparation and the provider request.
 * @param req - browser request after body decoding.
 * @param res - browser response that owns the disconnect notification.
 * @param timeoutMs - maximum discovery duration in milliseconds.
 * @param discover - model service operation that consumes the request's cancellation signal.
 * @returns the model service result if discovery finishes within the request lifetime.
 */
export async function withModelDiscoveryRequest<T>(req: IncomingMessage, res: ServerResponse, timeoutMs: number,
  discover: (signal: AbortSignal) => PromiseLike<T> | T): Promise<T> {
  const lifetime = new AbortController()
  const disconnected = () => { if (!res.writableFinished) lifetime.abort(new Error('Model discovery client disconnected')) }
  req.once('aborted', disconnected)
  res.once('close', disconnected)
  if (req.aborted || res.destroyed) disconnected()
  const timer = setTimeout(() => { lifetime.abort(new ModelDiscoveryTimeout()) }, timeoutMs).unref()
  try {
    lifetime.signal.throwIfAborted()
    const result = await discover(lifetime.signal)
    lifetime.signal.throwIfAborted()
    return result
  } catch (error) {
    lifetime.signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
    req.removeListener('aborted', disconnected)
    res.removeListener('close', disconnected)
  }
}
