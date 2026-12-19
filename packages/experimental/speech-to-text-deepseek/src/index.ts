/** Optional DeepSeek cloud speech provider. Activation never resolves a secret or contacts a speech service. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-credentials'
import { voiceHeaders, voiceReadiness } from '@deepseek-ai/dsh-experimental-voice-authorization'
import { SpeechTranscriptionError } from '@deepseek-ai/dsh-experimental-speech-to-text'
import type { SpeechInput, Transcript } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { multipartBody, recordingSeconds } from './audio.ts'
import { CloudReadiness } from './availability.ts'
import { Config, resolveOptions, type ResolvedOptions } from './config.ts'
import { attemptTranscription } from './request.ts'

export { Config } from './config.ts'
export const name = 'speech-to-text-deepseek'
export const inject = ['speechToText', 'credentials']

/**
 * Register the cloud recognizer and re-inspect its credentials on credential changes.
 * @param ctx - Host registry owner with the speech and credential services.
 * @param config - validated deployment configuration.
 */
export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  const options = resolveOptions(config)
  const readiness = new CloudReadiness(() => voiceReadiness(ctx, options))
  let credential = new AbortController()
  ctx.effect(() => () => { credential.abort(); readiness.dispose() }, 'speech-to-text-deepseek: readiness')
  const refresh = (): void => { void readiness.refresh() }
  ctx.on('credentials/reference-updated', (reference) => {
    if (reference !== options.reference) return
    const previous = credential
    credential = new AbortController()
    previous.abort()
    refresh()
  })
  ctx.effect(() => ctx.speechToText.register({
    info: { id: options.providerId, name: 'DeepSeek', location: 'cloud', destination: new URL(options.endpoint).origin, languages: ['auto'] },
    preparation: readiness,
    transcribe: async (input, signal) => await transcribe(ctx, options, input, signal, credential.signal),
  }), 'speech-to-text-deepseek: provider')
  refresh()
}

async function transcribe(
  ctx: Context, options: ResolvedOptions, input: SpeechInput, signal: AbortSignal, revoked: AbortSignal,
): Promise<Transcript> {
  const started = performance.now()
  const seconds = recordingSeconds(input.audio, options.maxDurationSeconds, options.maxRequestBytes)
  const { body, contentType } = multipartBody(input.audio)
  const headers = await voiceHeaders(ctx, options, AbortSignal.any([signal, revoked]))
  if (headers === undefined) throw new SpeechTranscriptionError('sign-in-required', 'Missing speech credential')
  const response = await attemptTranscription({ endpoint: options.endpoint, body, contentType, headers,
    timeoutMs: options.timeoutMs, maxResponseBytes: options.maxResponseBytes }, signal, revoked)
  signal.throwIfAborted()
  const outcome = revoked.aborted ? { kind: 'revoked' as const } : response
  switch (outcome.kind) {
    case 'text': {
      const audioSeconds = outcome.durationMs === undefined ? seconds : outcome.durationMs / 1000
      return { text: outcome.text, audioSeconds, inferenceSeconds: (performance.now() - started) / 1000 }
    }
    case 'credentials-rejected':
      throw new SpeechTranscriptionError('api-key-invalid', 'The speech API key was rejected')
    case 'revoked':
      throw new SpeechTranscriptionError('sign-in-required', 'The speech credential was revoked')
    case 'failed':
      throw new SpeechTranscriptionError(outcome.code, 'Cloud recognition failed')
    /* v8 ignore next -- closed-union exhaustiveness guard */
    default: return assertNever(outcome, 'speech attempt outcome')
  }
}
