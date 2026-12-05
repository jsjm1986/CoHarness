/** Distinguishes caller admission failures from errors produced by a DeepSeek HTTP request. */
import { LlmError, type LlmOperationDispatch } from '@deepseek-ai/dsh-llm'

/** A dispatch callback rejected before invoking the physical request. */
export class DispatchRefusal extends LlmError {
  constructor(cause: unknown) {
    super('Model dispatch was refused before the request.', 'DISPATCH_REFUSED', { cause })
  }
}

/**
 * Preserve a pre-request refusal across Files API fallback and credential recovery.
 * @param dispatch - caller's per-request admission callback.
 * @returns a dispatcher that distinguishes refusal from provider failures.
 */
export function guardDispatch(dispatch: LlmOperationDispatch): LlmOperationDispatch {
  return async (request, credentialSource) => {
    const attempt = { started: false }
    try {
      return await dispatch(() => {
        attempt.started = true
        return request()
      }, credentialSource)
    } catch (error) {
      if (!attempt.started) throw new DispatchRefusal(error)
      throw error
    }
  }
}
