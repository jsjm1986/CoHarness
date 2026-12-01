/** Errors raised by bounded Zstandard decoding. */

import { SessionPersistenceReadError } from '@deepseek-ai/dsh-session-persistence'

/** A compressed frame produced more plaintext than the configured budget. */
export class ZstdOutputLimitError extends SessionPersistenceReadError {
  /**
   * @param maxBytes - maximum plaintext bytes accepted by the decoder.
   */
  constructor(readonly maxBytes: number) {
    super('too-large', `Zstandard decompressed output exceeds ${maxBytes} bytes`)
    this.name = 'ZstdOutputLimitError'
  }
}
