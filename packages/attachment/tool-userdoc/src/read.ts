/** Bounded byte reading for the model-facing personal-document tool. */

import { TextDecoder } from 'node:util'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { UserDocRef } from '@deepseek-ai/dsh-userdoc'

/** Result of consuming a bounded document stream. */
export interface BoundedDocumentBytes {
  readonly bytes: Uint8Array
  readonly truncated: boolean
}

/** Stable failure code for a document that is not strict UTF-8 text. */
export const USERDOC_NOT_TEXT_CODE = 'USERDOC_NOT_TEXT' as const

/** Error raised when a document cannot be represented as strict UTF-8 text. */
export class PersonalDocumentTextError extends HarnessError {
  override readonly code = USERDOC_NOT_TEXT_CODE

  /**
   * @param _ref - metadata for the unreadable document, retained for the typed call site.
   * @param options - optional chained cause.
   */
  constructor(_ref: Pick<UserDocRef, 'name' | 'mediaType'>, options?: ErrorOptions) {
    super(
      'personal document is not a UTF-8 text file; use a format-specific document reader',
      USERDOC_NOT_TEXT_CODE,
      options,
    )
  }
}

/**
 * Read at most `maxBytes` from a document body and cancel the rest.
 * @param body - document byte stream.
 * @param maxBytes - maximum bytes to retain.
 * @param signal - cancellation signal owned by the tool execution.
 * @returns retained bytes and whether the stream exceeded the cap.
 */
export async function readBoundedBytes(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<BoundedDocumentBytes> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('maxBytes must be a positive safe integer')
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  try {
    while (true) {
      const next = await readWithAbort(reader, signal)
      if (next.done) break
      const chunk = next.value
      const remaining = maxBytes - total
      if (remaining <= 0) {
        truncated = true
        await cancelReader(reader)
        break
      }
      if (chunk.byteLength > remaining) {
        // Copy the retained prefix so a provider's oversized backing buffer is
        // not kept alive by the bounded result.
        chunks.push(chunk.slice(0, remaining))
        total += remaining
        truncated = true
        await cancelReader(reader)
        break
      }
      chunks.push(chunk)
      total += chunk.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes, truncated }
}

/** Cancel a provider reader without replacing the result with a close race. */
async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel()
  } catch {
    // The provider may have closed or failed the stream already; the caller is
    // abandoning the remainder and has no useful recovery action here.
  }
}

/**
 * Decode strict UTF-8, withholding any partial final code point until the next window.
 * The formatter counts and strips a BOM only at the start of the file.
 * @param value - retained bytes and truncation state.
 * @param ref - document metadata for an unreadable-file error.
 * @returns decoded text and its truncation state.
 */
export function decodeDocumentText(
  value: BoundedDocumentBytes,
  ref: Pick<UserDocRef, 'name' | 'mediaType'>,
): { text: string; truncatedBytes: boolean } {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  try {
    return { text: decoder.decode(value.bytes, { stream: value.truncated }), truncatedBytes: value.truncated }
  } catch (error) {
    throw new PersonalDocumentTextError(ref, { cause: error })
  }
}

/** Read one stream chunk while preserving cancellation when the reader ignores it. */
/* jscpd:ignore-start -- document bodies have an independent cancellation boundary. */
async function readWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    await cancelReader(reader)
    throw cancellationError(signal)
  }
  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => { signal.removeEventListener('abort', onAbort) }
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      cleanup()
      callback()
    }
    const onAbort = (): void => {
      finish(() => {
        // Wait for the provider's cancellation to settle before releasing the
        // reader lock, so an aborted tool leaves no in-flight body operation.
        void cancelReader(reader).then(() => { reject(cancellationError(signal)) })
      })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void reader.read().then(
      (value) => { finish(() => { resolve(value) }) },
      (error: unknown) => { finish(() => { reject(error instanceof Error ? error : new Error(String(error), { cause: error })) }) },
    )
  })
}
/* jscpd:ignore-end */

/** Convert an arbitrary AbortSignal reason to the Error expected by callers. */
function cancellationError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  return new Error('personal document read was cancelled', { cause: signal.reason })
}
