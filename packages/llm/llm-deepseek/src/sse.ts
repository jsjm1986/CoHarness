/** SSE framing delegated to eventsource-parser; JSON errors remain provider failures. */

import { EventSourceParserStream } from 'eventsource-parser/stream'
import type { ParseError } from 'eventsource-parser'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { object } from './replay.ts'
import { providerError } from './transport.ts'

const MAX_SSE_DATA_BYTES = 8 * 1024 * 1024
// The parser counts the unfinished line prefix and a trailing line break as buffered characters.
const MAX_SSE_BUFFER_CHARS = MAX_SSE_DATA_BYTES + 16

/** Decode complete SSE frames without treating an unterminated tail as an event.
 * @param body - provider response bytes.
 * @param activity - pulse the idle watchdog for events and heartbeat comments.
 * @returns JSON events, including message_stop; the translator owns completion.
 */
export async function* parseSse(body: ReadableStream<BufferSource>, activity: () => void): AsyncGenerator<Record<string, unknown>> {
  const events = body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({
    onComment: activity,
    maxBufferSize: MAX_SSE_BUFFER_CHARS,
    onError(error) {
      // EventSourceParserStream types its forwarded ParseError as Error.
      if ((error as ParseError).type === 'max-buffer-size-exceeded') {
        throw new LlmError('DeepSeek Messages SSE frame exceeds its byte limit.', 'RESPONSE_TOO_LARGE', { cause: error })
      }
    },
  }))
  for await (const frame of events) {
    activity()
    if (frame.data.length > MAX_SSE_DATA_BYTES / 3 && Buffer.byteLength(frame.data) > MAX_SSE_DATA_BYTES) {
      throw new LlmError('DeepSeek Messages SSE frame exceeds its byte limit.', 'RESPONSE_TOO_LARGE')
    }
    let raw: unknown
    try { raw = JSON.parse(frame.data) } catch (_invalidSseJson) {
      throw new LlmError('DeepSeek Messages SSE contains invalid JSON', 'MALFORMED_RESPONSE')
    }
    const event = object(raw)
    if (typeof event.type !== 'string' || (frame.event !== undefined && frame.event !== event.type)) {
      throw new LlmError('DeepSeek Messages SSE event type mismatch', 'MALFORMED_RESPONSE')
    }
    if (event.type === 'error') throw providerError(event, undefined)
    yield event
  }
}
