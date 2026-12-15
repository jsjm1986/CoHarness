/** Locale-owned messages shared by microphone preview and dictation. */
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { RecordingError } from './audio.ts'
import type { NS } from './locales.ts'

/**
 * Translate a capture or transcription failure.
 * @param failure - the rejected value.
 * @param t - the active voice-input translator.
 * @param stage - fallback message for errors without a recording code.
 * @returns localized failure text.
 */
export function failureText(failure: unknown, t: PropsLocale<typeof NS>['t'], stage: 'failed' | 'devicesFailed' | 'previewFailed' = 'failed'): string {
  return failure instanceof RecordingError ? t(failure.kind)
    : t(stage, { message: failure instanceof Error ? failure.message : String(failure) })
}
