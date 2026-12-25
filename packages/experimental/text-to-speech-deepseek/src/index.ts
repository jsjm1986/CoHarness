/** Optional DeepSeek cloud speech provider. Activation never resolves a secret or contacts a speech service. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-credentials'
import { voiceHeaders, voiceReadiness } from '@deepseek-ai/dsh-experimental-voice-authorization'
import { SpeechSynthesisError } from '@deepseek-ai/dsh-experimental-text-to-speech'
import type { SynthesisInput } from '@deepseek-ai/dsh-experimental-text-to-speech/types'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { CredentialAvailability } from './availability.ts'
import { Config, resolveOptions, type ResolvedOptions } from './config.ts'
import { openSynthesis } from './request.ts'

export { Config } from './config.ts'
export const name = 'text-to-speech-deepseek'
export const inject = ['textToSpeech', 'credentials']

/** The API bills and limits a request by 10,000 units where a Chinese character counts two, so 5,000 code units always fit. */
const MAX_CHARACTERS = 5_000
/** Sample rate of the API's `pcm` format. */
const SAMPLE_RATE = 24_000
/** `voice_id` values of the API: `stella` is its female default, `tide` its male voice. */
const VOICES: readonly string[] = ['stella', 'tide']
const IDLE = 'TTS_AUDIO_IDLE'
/**
 * Register the cloud synthesizer and re-inspect its credentials on credential changes.
 * @param ctx - Host registry owner with the synthesis and credential services.
 * @param config - validated deployment configuration.
 */
export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  const options = resolveOptions(config)
  const availability = new CredentialAvailability(() => voiceReadiness(ctx, options))
  ctx.effect(() => () => { availability.stop() }, 'text-to-speech-deepseek: availability')
  const refresh = (): void => { void availability.refresh() }
  ctx.on('credentials/reference-updated', refresh)
  ctx.effect(() => ctx.textToSpeech.register({
    info: {
      id: options.providerId, name: 'DeepSeek', location: 'cloud', destination: new URL(options.endpoint).origin,
      audio: { encoding: 'pcm-s16le', sampleRate: SAMPLE_RATE }, maxCharacters: MAX_CHARACTERS, voices: VOICES,
    },
    availability,
    synthesize: (input, signal) => synthesize(ctx, options, input, signal),
  }), 'text-to-speech-deepseek: provider')
  refresh()
}

async function* synthesize(ctx: Context, options: ResolvedOptions, input: SynthesisInput, caller: AbortSignal): AsyncGenerator<Uint8Array> {
  const consumer = new AbortController()
  using watchdog = idleWatchdog(AbortSignal.any([consumer.signal, caller]), options.idleTimeoutMs, IDLE)
  const audio = request(ctx, options, input, watchdog.signal)
  try {
    for (;;) {
      const next = await watchdog.next(audio)
      if (next.done === true) return
      yield next.value
    }
  } catch (error) {
    if (timeoutOf(watchdog.signal, IDLE) !== undefined) {
      throw new SpeechSynthesisError('timeout', `No audio arrived within ${options.idleTimeoutMs} ms`, { cause: error })
    }
    caller.throwIfAborted()
    if (error instanceof SpeechSynthesisError) throw error
    throw new SpeechSynthesisError('service-unavailable', 'Cloud synthesis request failed', { cause: error })
  } finally {
    consumer.abort()
    // The abort above ends the request. A wait the deadline abandoned can stay pending, and the generator queues its
    // return behind that wait, so the return is not awaited.
    /* v8 ignore next -- the detached return only rejects while unwinding an abandoned request. */
    void audio.return(undefined).catch(() => {})
  }
}

/** One authorized request: its classified head, then the audio body. The request ends with its credential. */
async function* request(
  ctx: Context, options: ResolvedOptions, input: SynthesisInput, signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const headers = await voiceHeaders(ctx, options, signal)
  if (headers === undefined) throw new SpeechSynthesisError('sign-in-required', 'Missing speech credential')
  const opened = await openSynthesis({ endpoint: options.endpoint, headers, text: input.text, voice: input.voice }, signal)
  signal.throwIfAborted()
  switch (opened.kind) {
    case 'audio': {
      let received = 0
      try {
        for await (const chunk of opened.body) {
          signal.throwIfAborted()
          received += chunk.byteLength
          yield chunk
        }
      } catch (error) {
        if (signal.aborted) throw error
        throw new SpeechSynthesisError('service-error', `Cloud synthesis audio ended early after ${received} bytes`, { cause: error })
      }
      if (received === 0) throw new SpeechSynthesisError('service-error', 'Cloud synthesis returned no audio')
      return
    }
    case 'credentials-rejected':
      throw new SpeechSynthesisError('api-key-invalid', 'The speech API key was rejected')
    case 'failed':
      throw new SpeechSynthesisError(opened.code, 'Cloud synthesis failed')
    /* v8 ignore next -- closed-union exhaustiveness guard */
    default: return assertNever(opened, 'speech synthesis response')
  }
}
