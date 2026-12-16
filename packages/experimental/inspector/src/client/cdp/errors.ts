/** Client Runtime failures that belong to the transport rather than evaluated JavaScript. */

import type { ClientRuntimeError } from '../../shared/bridge/messages/runtime/index.ts'

const MAX_RUNTIME_ERROR_MESSAGE_LENGTH = 2_048

/**
 * Bound a Client Runtime diagnostic without splitting a surrogate pair.
 * @param message - Client diagnostic before transport.
 * @returns A prefix of at most 2,048 UTF-16 code units.
 */
export function boundedErrorMessage(message: string): string {
  const limit = MAX_RUNTIME_ERROR_MESSAGE_LENGTH
  const point = message.codePointAt(limit - 1)
  return message.slice(0, point !== undefined && point > 0xffff ? limit - 1 : limit)
}

/** Failure returned through the typed Client Runtime error outcome. */
export class ClientRuntimeExecutionError extends Error {
  constructor(readonly code: ClientRuntimeError['code'], message: string) {
    super(message)
  }
}
