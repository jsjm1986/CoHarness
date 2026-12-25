/** Authenticated, cancellation-aware Client access to the speech capability. */
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { SpeechTranscriptionError } from '@deepseek-ai/dsh-experimental-speech-to-text'
import { VoiceGrants } from '@deepseek-ai/dsh-experimental-voice-authorization'
import type { VoiceGrant } from '@deepseek-ai/dsh-experimental-voice-authorization/types'
import type { SpeechPreparationOptions, SpeechProviderId, SpeechSelectionPatch, Transcript } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import type { CloudTranscriptionRequest, RecordingApproval, SpeechCatalog, TranscriptionRequest } from './types.ts'
import { validateWave } from '@deepseek-ai/dsh-experimental-speech-to-text/wave'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Experimental speech Remote controller. */
    speechController: SpeechController
  }
}

/** Limits applied before decoding or calling a provider. */
export interface Config {
  /** Maximum decoded WAV bytes per request. */
  maxAudioBytes: number
  /** Maximum PCM recording duration in seconds. */
  maxDurationSeconds: number
}

/** Speech calls never activate or submit to an Agent. */
export default class SpeechController extends TypertRemoteService {
  static inject = ['speechToText', 'typert']
  static Config: z<Config> = z.object({
    maxAudioBytes: z.natural().min(46).default(4 * 1024 * 1024),
    maxDurationSeconds: z.number().min(1).default(120),
  })

  private readonly permissions: VoiceGrants

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'speechController', { namespace: 'speech' })
    this.permissions = new VoiceGrants(ctx)
  }

  /**
   * Read provider choices without preparing a recognizer.
   * @returns available providers, resolved default, and recording limits.
   */
  @Remote
  catalog(): SpeechCatalog {
    return { ...this.ctx.speechToText.snapshot(), ...this.config }
  }

  /**
   * Follow provider readiness independently of Session and preparation lifetimes.
   * @param signal - Client observation lifetime.
   * @returns initial and subsequent complete readiness snapshots.
   */
  @Remote({ mode: 'stream' })
  async *follow(signal: AbortSignal): AsyncIterable<SpeechCatalog> {
    for await (const snapshot of this.ctx.speechToText.follow(signal)) yield { ...snapshot, ...this.config }
  }

  /**
   * Persist the user's recognition preferences.
   * @param patch - changed preference fields.
   * @returns after preferences are saved.
   */
  @Remote
  configure(patch: SpeechSelectionPatch): Promise<void> { return this.ctx.speechToText.configure(patch) }

  /**
   * Start or join one Host-owned preparation task.
   * @param providerId - selected recognizer.
   * @param options - task-local source selection validated by the provider.
   */
  @Remote
  prepare(providerId: SpeechProviderId, options?: SpeechPreparationOptions): void { this.ctx.speechToText.prepare(providerId, options) }

  /**
   * Explicitly cancel resource preparation.
   * @param providerId - selected recognizer.
   * @returns after the preparation task settles.
   */
  @Remote
  cancelPreparation(providerId: SpeechProviderId): Promise<void> { return this.ctx.speechToText.cancelPreparation(providerId) }

  /**
   * Confirm one recording for the cloud destination displayed to this participant.
   * @param request - explicit recording approval in the current Session.
   * @param signal - the approving Client's connection and recording lifetime.
   * @returns single-use capability valid until this stream ends.
   */
  @Remote({ mode: 'stream', resources: { session: request => request.sessionId } })
  async *authorize(request: RecordingApproval, signal: AbortSignal): AsyncIterable<VoiceGrant> {
    const speech = this.ctx.speechToText
    const provider = speech.snapshot().providers.find(p => p.id === request.providerId)
    if (!request.sessionId || provider?.location !== 'cloud' ||
      provider.preparation.phase !== 'ready' || request.destination !== (provider.destination ?? provider.name)) {
      throw new Error('The confirmed recording destination is unavailable')
    }
    yield* this.permissions.issue({
      purpose: request.purpose, sessionId: request.sessionId, provider: provider.id, destination: request.destination,
    }, speech.providerLifetime(provider.id), signal)
  }

  /**
   * Validate and transcribe one local recording without requiring a Session.
   * @param request - canonical WAV encoded as base64, provider id and language hint.
   * @param signal - Client cancellation or Remote contribution disposal.
   * @returns final transcript without adding a Session event.
   */
  @Remote
  async transcribe(request: TranscriptionRequest, signal: AbortSignal): Promise<Transcript> {
    return await this.recognize(request, signal)
  }

  /**
   * Submit one recording through a separate Session-routed operation, never through the unscoped local call.
   * @param request - bounded recording and approval for the selected cloud provider.
   * @param signal - Client cancellation or Remote disposal.
   * @returns final transcript without adding a Session event.
   */
  @Remote({ resources: { session: request => request.sessionId } })
  async transcribeCloud(request: CloudTranscriptionRequest, signal: AbortSignal): Promise<Transcript> {
    return await this.recognize(request, signal, request)
  }

  private async recognize(request: TranscriptionRequest, signal: AbortSignal, approved?: CloudTranscriptionRequest): Promise<Transcript> {
    signal.throwIfAborted()
    const encoded = request.audioBase64
    if (encoded.length > Math.ceil(this.config.maxAudioBytes / 3) * 4) {
      throw new RemoteError('speech/invalid-audio', 'Audio is invalid or exceeds the configured byte limit', { reason: 'encoding-or-size' })
    }
    let audio: Buffer
    try {
      audio = Buffer.from(encoded, 'base64')
      if (audio.toString('base64') !== encoded) throw new Error('Audio must use canonical base64 encoding')
      if (audio.length > this.config.maxAudioBytes) throw new Error('Audio exceeds the configured byte limit')
      validateWave(audio, this.config.maxDurationSeconds)
    } catch (error) {
      signal.throwIfAborted()
      const reason = error instanceof Error ? error.message : String(error)
      throw new RemoteError('speech/invalid-audio', reason, { reason })
    }
    try {
      const spec = this.ctx.speechToText.resolve({ audio,
        ...request.providerId === undefined ? {} : { providerId: request.providerId },
        ...request.language === undefined ? {} : { language: request.language },
      })
      const provider = spec.provider.info
      if (approved === undefined && provider.location === 'host-local') return await this.ctx.speechToText.transcribe(spec, signal)
      if (!approved?.sessionId || provider.location !== 'cloud') throw new Error('Cloud transcription requires a separate Session approval')
      const live = await this.permissions.claim(approved.grant, {
        purpose: 'send-recording', sessionId: approved.sessionId, provider: provider.id, destination: provider.destination ?? provider.name,
      }, 'recording', signal)
      const transcript = await this.ctx.speechToText.transcribe(spec, live)
      live.throwIfAborted()
      return transcript
    } catch (error) {
      signal.throwIfAborted()
      const reason = error instanceof Error ? error.message : String(error)
      const details = error instanceof SpeechTranscriptionError ? { reason, code: error.code } : { reason }
      throw new RemoteError('speech/transcription-failed', reason, details)
    }
  }
}
