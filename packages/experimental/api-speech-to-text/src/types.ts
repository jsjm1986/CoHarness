/** JSON-safe inputs and results of the experimental speech Remote namespace. */
import type { SpeechFailureCode, SpeechProviderId, SpeechSnapshot } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import type { VoiceGrant } from '@deepseek-ai/dsh-experimental-voice-authorization/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Audio encoding or intake limits prevented transcription. */
    'speech/invalid-audio': { readonly reason: string }
    /** The selected provider rejected transcription; `code` is present when the provider classified the failure. */
    'speech/transcription-failed': { readonly reason: string; readonly code?: SpeechFailureCode }
  }
}

export type { VoiceGrant } from '@deepseek-ai/dsh-experimental-voice-authorization/types'

/** Confirmation shown for one recording on this Session. */
export interface RecordingApproval {
  readonly purpose: 'send-recording'
  readonly sessionId: SessionId
  readonly providerId: SpeechProviderId
  readonly destination: string
}

/** Complete recording submitted for transcription, separate from Session admission. */
export interface TranscriptionRequest {
  readonly audioBase64: string
  readonly providerId?: SpeechProviderId
  readonly language?: string
}

/** Session-scoped recording submitted to the exact approved cloud provider. */
export interface CloudTranscriptionRequest extends TranscriptionRequest {
  readonly sessionId: SessionId
  readonly providerId: SpeechProviderId
  readonly grant: VoiceGrant
}

/** Current provider choices and audio intake limits. */
export interface SpeechCatalog extends SpeechSnapshot {
  readonly maxAudioBytes: number
  readonly maxDurationSeconds: number
}
